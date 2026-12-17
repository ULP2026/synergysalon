/**
 * A no-show fee that succeeded is split by the stylist's arrangement and paid
 * out, booth rent first; refunds and disputes take it back (card on file,
 * Task 11). Every case is driven from a SIGNED payment_intent.succeeded
 * through the staff router, as Stripe sends it, with a stand-in Stripe that
 * dedupes on the idempotency key as Stripe does (never the network).
 *
 * Figures: a $100 fee (10000) that Stripe charged 320 for. Example values
 * (60%, $200 a week) are the tests' own; nothing in the app has a default.
 *
 * A ZZ salon of its own (zz-cof-settle), removed before and after with every
 * row it made; no key that could reach a provider is left set.
 */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { Readable } from 'node:stream';
import test, { after } from 'node:test';

import { takeTurnsWithCardFixtures } from './card-fixtures-lock.js';

import { DateTime } from 'luxon';
import pg from 'pg';

import { createSession } from '../api/_lib/auth.js';
import { pool } from '../api/_lib/db.js';
import { ensureSchema } from '../api/_lib/ensure-schema.js';
import { flagFee } from '../api/_lib/fees.js';
import { setGooglePushForTests } from '../api/_lib/google-mirror.js';
import { setGoogleReaderForTests } from '../api/_lib/google-busy.js';
import { accrueRent, ledgerDue, periodStartFor, rentStatement } from '../api/_lib/rent.js';
import { StripeError, createTransfer, setStripeTransport } from '../api/_lib/stripe.js';
import { refundFee, setAfterMarkForTests, setAfterSendForTests, setFeeReadWaitsForTests } from '../api/_lib/settlement.js';
import router from '../api/staff/[action].js';
import ticketRoute from '../api/staff/_routes/appointment.js';
import moneyRoute from '../api/staff/_routes/money.js';

// Splitting is gated on STRIPE_PAYOUTS (the product owner, 2026-11-26): these
// cases are about the split, so they run with payouts on; the gate's own test
// switches it off for itself.
const savedPayouts = process.env.STRIPE_PAYOUTS;
process.env.STRIPE_PAYOUTS = 'on';
after(() => { if (savedPayouts === undefined) delete process.env.STRIPE_PAYOUTS; else process.env.STRIPE_PAYOUTS = savedPayouts; });

const skip = process.env.DATABASE_URL ? false : 'DATABASE_URL is not set';
takeTurnsWithCardFixtures();

const TENANT = 'zz-cof-settle';
const SLUG = 'zz-cof-settle-st';
const TZ = 'America/New_York';
const FEE = 10000;
const STRIPE_FEE = 320;
const POLICY = { on: true, feeCents: FEE, windowHours: 24, graceMin: 20, stylists: [SLUG], version: 1 };
const SALON_ACCT = 'acct_zz_cof_settle_salon';
const STYLIST_ACCT = 'acct_zz_cof_settle_stylist';
const PM = 'pm_zz_cof_settle';
const CUS = 'cus_zz_cof_settle';
const SECRET = 'whsec_test_zz';
const INBOX = 'zz-cof-settle-inbox@example.com';
const SENDERS = ['RESEND_API_KEY', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET', 'TOKEN_KEY', 'STRIPE_WEBHOOK_SECRET', 'STRIPE_SECRET_KEY', 'ANTHROPIC_API_KEY'];

function quietEnv() {
  const saved = Object.fromEntries(SENDERS.map((k) => [k, process.env[k]]));
  for (const k of SENDERS) delete process.env[k];
  process.env.STRIPE_WEBHOOK_SECRET = SECRET;
  return () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  };
}

/** Every email the app tries to send is kept here; the client is a stand-in, so nothing leaves. */
function mailbox() {
  const mails = [];
  const savedClient = globalThis.__synergyResend;
  process.env.RESEND_API_KEY = 're_test_zz';
  globalThis.__synergyResend = { emails: { send: async (m) => { mails.push(m); return { data: { id: 'zz' }, error: null }; } } };
  return { mails, restore() { globalThis.__synergyResend = savedClient; } };
}

function respond(resolve) {
  return {
    statusCode: 200, headers: {},
    status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; return this; },
    end(text) { resolve({ status: this.statusCode, body: text ? JSON.parse(text) : null }); },
  };
}

function callRoute(route, url, body, method, cookie) {
  return new Promise((resolve) => {
    route({ method, url, headers: { cookie, host: 'localhost', origin: 'http://localhost' }, body }, respond(resolve));
  });
}
const money = (f, who, body) => callRoute(moneyRoute, '/api/staff/money', body, 'PATCH', f.cookie[who]);
/**
 * The refund itself, as an approved request makes it (refund-requests.js;
 * the review is tested at the end of this file), with the refunded total it
 * was asked against: by default the fee's as it stands, or `shown` for a
 * stale one. Answered in the shape a request gets.
 */
async function refundDirect(f, who, ...args) {
  try {
    return { status: 200, body: { ok: true, fee: await refundFee(f.t, f[who], ...args) } };
  } catch (err) {
    if (!err.status) throw err;
    return { status: err.status, body: { error: err.message, code: err.code } };
  }
}
async function refund(f, who, fee, amountCents, shown) {
  const expectedRefundedCents = shown ?? (await pool().query(
    'SELECT refunded_cents FROM fee_charges WHERE id = $1::uuid', [fee])).rows[0]?.refunded_cents ?? 0;
  return refundDirect(f, who, fee, amountCents, expectedRefundedCents);
}

const sign = (raw, t = Math.floor(Date.now() / 1000)) =>
  `t=${t},v1=${createHmac('sha256', SECRET).update(`${t}.`).update(raw).digest('hex')}`;

/** Stripe's webhook through the staff router, its body a raw signed stream as Vercel hands it over. */
function hook(event) {
  const bytes = Buffer.from(JSON.stringify(event));
  const req = Readable.from([bytes]);
  req.method = 'POST';
  req.url = '/api/staff/stripe-hook';
  req.query = { action: 'stripe-hook' };
  req.headers = { host: 'localhost', 'stripe-signature': sign(bytes) };
  Object.defineProperty(req, 'body', { get() { throw new Error('req.body was read before the raw stream'); } });
  return new Promise((resolve) => { router(req, respond(resolve)); });
}

let evt = 0;
const eventId = () => `evt_zz_cof_settle_${Date.now()}_${evt += 1}`;

async function cleanup(db) {
  const zzTenants = `SELECT id FROM tenants WHERE slug LIKE '${TENANT}%'`;
  const zzFees = `SELECT id FROM fee_charges WHERE tenant_id IN (${zzTenants})`;
  await db.query("DELETE FROM stripe_events WHERE id LIKE 'evt_zz_cof_settle%'");
  await db.query(`DELETE FROM fee_transfers WHERE fee_charge_id IN (${zzFees})`);
  await db.query(`DELETE FROM holdback_ledger WHERE tenant_id IN (${zzTenants})`);
  await db.query(`DELETE FROM fee_charges WHERE tenant_id IN (${zzTenants})`);
  await db.query(`DELETE FROM message_sends WHERE to_email LIKE '${TENANT}%'`);
  await db.query(`DELETE FROM appointments WHERE tenant_id IN (${zzTenants})`);
  // Everything else the salon owns goes with it (ON DELETE CASCADE).
  await db.query(`DELETE FROM tenants WHERE slug LIKE '${TENANT}%'`);
}

async function sessionFor(user) {
  const res = { headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; } };
  await createSession(res, user);
  return String(res.headers['set-cookie']).split(';')[0];
}

const today = () => DateTime.now().setZone(TZ).startOf('day');
const day = (n) => today().plus({ days: n }).toISODate();

/** The ZZ salon: its own Stripe account (or none), an owner, a manager, and one stylist with an Express account. */
async function setup(db, { salonAccount = SALON_ACCT, paySettings = {} } = {}) {
  await ensureSchema();
  const { rows: [t] } = await db.query(
    `INSERT INTO tenants (slug, name, timezone, stripe_account_id, noshow_policy, pay_settings, reply_to)
     VALUES ($1::text, 'ZZ Cof Settle Salon', $2::text, $3::text, $4::jsonb, $5::jsonb, $6::text)
     RETURNING id, slug, name, timezone`,
    [TENANT, TZ, salonAccount, JSON.stringify(POLICY), JSON.stringify(paySettings), INBOX],
  );
  const person = async (key, role, account = null) => (await db.query(
    `INSERT INTO staff_users (tenant_id, email, password_hash, name, role, onboarded_at, stripe_account_id)
     VALUES ($1::uuid, $2::text, 'x', $3::text, $4::staff_role, now(), $5::text) RETURNING *`,
    [t.id, `${TENANT}-${key}@example.com`, `ZZ Cof Settle ${key}`, role, account])).rows[0];
  const owner = await person('owner', 'owner');
  const manager = await person('manager', 'manager');
  const stylistUser = await person('stylist', 'stylist', STYLIST_ACCT);
  const { rows: [st] } = await db.query(
    `INSERT INTO stylists (tenant_id, slug, name, staff_user_id, active, service_details, noshow_fee_cents)
     VALUES ($1::uuid, $2::text, 'ZZ Cof Settle Stylist', $3::uuid, true, '{"lunch": false}'::jsonb, 10000) RETURNING id`,
    [t.id, SLUG, stylistUser.id]);
  const { rows: [svc] } = await db.query(
    `INSERT INTO services (tenant_id, slug, name, category, duration_min)
     VALUES ($1::uuid, 'zz-cof-settle-cut', 'ZZ Cut', 'cuts', 30) RETURNING id`, [t.id]);
  const { rows: [c] } = await db.query(
    `INSERT INTO contacts (tenant_id, name, email, phone, source, status, stripe_customer_id)
     VALUES ($1::uuid, 'ZZ Cof Settle Client', $2::text, '8135550177', 'test', 'booked', $3::text) RETURNING id`,
    [t.id, `${TENANT}-client@example.com`, CUS]);
  return {
    t, owner, manager, stylistUser, stylistId: st.id, svcId: svc.id, contactId: c.id,
    cookie: { owner: await sessionFor(owner), manager: await sessionFor(manager), stylist: await sessionFor(stylistUser) },
  };
}

/** The stylist's arrangement, written as the money settings save writes it. */
async function arrange(db, f, a) {
  await db.query(
    `UPDATE stylists SET pay_type = $2::text, stylist_pct = $3::numeric, rent_cents = $4::int, rent_period = $5::text,
            rent_starts_on = $6::date, rent_accrues_from = $6::date WHERE id = $1::uuid`,
    [f.stylistId, a.payType, a.stylistPct ?? null, a.rentCents ?? null, a.rentPeriod ?? null, a.rentStartsOn ?? null]);
}
const commission = { payType: 'commission', stylistPct: 60 };
const renter = (rentCents, rentPeriod = 'week', rentStartsOn = day(-2)) => ({ payType: 'booth_renter', rentCents, rentPeriod, rentStartsOn });

const stylistRow = async (db, f) => (await db.query(
  `SELECT id, tenant_id, pay_type, rent_cents, rent_period, to_char(rent_starts_on, 'YYYY-MM-DD') AS rent_starts_on,
          to_char(rent_accrues_from, 'YYYY-MM-DD') AS rent_accrues_from FROM stylists WHERE id = $1::uuid`, [f.stylistId])).rows[0];

let seq = 0;
/** A booked visit that started an hour ago, with the guest's card and agreement. */
async function visit(db, f) {
  seq += 1;
  const ref = `ZZCOFS${String(Date.now()).slice(-4)}${seq}`.slice(0, 12);
  const start = new Date(Date.now() - (seq + 1) * 3600000).toISOString();
  const { rows: [a] } = await db.query(
    `INSERT INTO appointments (tenant_id, ref, stylist_id, service_id, contact_id, starts_at, duration_min,
                               buffer_min, during, guest_name, guest_email, guest_phone, manage_token, status,
                               card_pm_id, card_brand, card_last4, card_saved_at, consent_at, policy, card_customer_id)
     VALUES ($1::uuid, $2::text, $3::uuid, $4::uuid, $5::uuid, $6::timestamptz, 10, 0,
             tstzrange($6::timestamptz, $6::timestamptz + interval '10 minutes', '[)'),
             'ZZ Cof Settle Client', $7::text, '8135550177', $8::text, 'booked',
             $9::text, 'visa', '4242', now(), now(), $10::jsonb, $11::text)
     RETURNING *`,
    [f.t.id, ref, f.stylistId, f.svcId, f.contactId, start, `${TENANT}-client@example.com`, `tok-${ref}`, PM,
      JSON.stringify({ ...POLICY, consent: 'zz consent' }), CUS],
  );
  return a;
}

/**
 * A no-show flagged through the app's own flagFee (so its arrangement
 * snapshot is the real one), then approved: charging on `attempt`, with the
 * PaymentIntent's id stored unless `storePi` is false (the approve's reply lost).
 */
async function chargingFee(db, f, { attempt = 1, storePi = true } = {}) {
  const a = await visit(db, f);
  const fee = await flagFee(db, f.t, a, 'no_show', { userId: f.stylistUser.id, via: 'staff' });
  assert.ok(fee, 'the fee is flagged');
  await db.query("UPDATE appointments SET status = 'no_show' WHERE id = $1::uuid", [a.id]);
  const pi = `pi_zz_cof_settle_${fee.id.slice(0, 8)}_a${attempt}`;
  await db.query(
    `UPDATE fee_charges SET status = 'charging', attempts = $2::int, decided_by = $3::uuid, decided_at = now(),
            payment_intent_id = $4::text WHERE id = $1::uuid`,
    [fee.id, attempt, f.owner.id, storePi ? pi : null]);
  return { appt: a, fee: { ...fee, attempts: attempt }, pi, charge: `ch_zz_cof_settle_${fee.id.slice(0, 8)}_a${attempt}` };
}

/** The signed event Stripe sends when the fee's PaymentIntent succeeds. */
const succeeded = (f, { fee, pi, charge }, { attempt = fee.attempts, id = eventId() } = {}) => ({
  id, type: 'payment_intent.succeeded',
  data: {
    object: {
      id: pi, object: 'payment_intent', status: 'succeeded', amount: FEE, currency: 'usd', latest_charge: charge,
      metadata: { fee: fee.id, booking: fee.appointment_id, stylist: fee.stylist_id, tenant: f.t.id, attempt: String(attempt) },
    },
  },
});

/**
 * A stand-in Stripe. Charges answer from state.charges (with their balance
 * transaction, the only source of the Stripe fee); transfers, reversals and
 * refunds are kept by idempotency key and a repeated key returns the first
 * answer, as Stripe does. state.cutOff(call) can make one call create its
 * object and then lose the answer, as a dropped connection does.
 *
 * Also, for a send whose answer was lost: state.hang(call) leaves one
 * transfer request running at Stripe (the app's side times out); until
 * state.finish(key), the same key is answered 409, as Stripe answers while
 * a request with that key is in progress. state.hidden holds transfer ids
 * not listed yet, and state.transfersDown drops every transfer request
 * before it reaches Stripe.
 */
function stripe(state) {
  Object.assign(state, {
    calls: [], charges: {}, transfers: new Map(), reversals: new Map(), refunds: new Map(), disputes: {}, intents: {},
    keyed: new Map(), pending: new Map(), hidden: new Set(),
    finish: (key) => { const done = state.pending.get(key); state.pending.delete(key); done(); },
  });
  setStripeTransport(async (method, path, params, headers) => {
    const key = headers['Idempotency-Key'] || null;
    const call = { method, path, params, key };
    state.calls.push(call);
    const lose = () => { if (state.cutOff?.(call)) { state.cutOff = null; throw new TypeError('fetch failed'); } };
    if (method === 'GET' && path.startsWith('/charges/')) {
      const ch = state.charges[decodeURIComponent(path.slice('/charges/'.length))];
      if (!ch) throw new StripeError('No such charge', { status: 404, code: 'resource_missing' });
      return ch;
    }
    if (method === 'GET' && path.startsWith('/disputes/')) return state.disputes[decodeURIComponent(path.slice(10))];
    if (method === 'POST' && path === '/payment_intents') return state.paymentIntent(params);
    const intent = path.match(/^\/payment_intents\/([^/]+)(\/cancel)?$/);
    if (intent) {
      if (state.intentsDown) throw new TypeError('fetch failed');
      const id = decodeURIComponent(intent[1]);
      if (!state.intents[id]) throw new StripeError('No such payment_intent', { status: 404, code: 'resource_missing' });
      if (method === 'POST' && intent[2]) state.intents[id].status = 'canceled';
      return state.intents[id];
    }
    const one = method === 'GET' && path.match(/^\/transfers\/([^/]+)$/);
    if (one) {
      if (state.transferReadDown) throw new TypeError('fetch failed');
      const id = decodeURIComponent(one[1]);
      const tr = [...state.transfers.values()].find((t) => t.id === id);
      if (!tr) throw new StripeError('No such transfer', { status: 404, code: 'resource_missing' });
      const reversed = [...state.reversals.values()].filter((r) => r.transfer === id).reduce((n, r) => n + r.amount, 0);
      return { ...tr, amount_reversed: reversed + (state.reversedElsewhere?.[id] || 0) };
    }
    if (method === 'GET' && path === '/transfers') {
      if (state.listDown) throw new TypeError('fetch failed');
      const all = [...state.transfers.values()]
        .filter((t) => t.transfer_group === params.transfer_group && !state.hidden.has(t.id));
      const from = params.starting_after ? all.findIndex((t) => t.id === params.starting_after) + 1 : 0;
      const size = state.pageSize || params.limit;
      return { object: 'list', data: all.slice(from, from + size), has_more: from + size < all.length };
    }
    // Stripe's idempotency, as it behaves: a key's first answer, a result
    // or a refusal, is kept; the same request again gets that answer back;
    // the key with other figures is refused (idempotency_error, 400).
    const once = (store, make, { refusable = false } = {}) => {
      const body = JSON.stringify([path, params]);
      if (state.pending.has(key)) {
        throw new StripeError('There is currently another in-progress request using this idempotency key.',
          { status: 409, type: 'idempotency_error', code: 'idempotency_key_in_use' });
      }
      const seen = state.keyed.get(key);
      if (seen) {
        if (seen.body !== body) {
          throw new StripeError('Keys for idempotent requests can only be used with the same parameters they were first used with.',
            { status: 400, type: 'idempotency_error' });
        }
        if (seen.error) throw seen.error;
        lose();
        return seen.result;
      }
      // A connection dropped before Stripe made anything.
      if (state.dropBefore?.(call)) { state.dropBefore = null; throw new TypeError('fetch failed'); }
      // Still running at Stripe when the app gave up on it.
      if (state.hang?.(call)) {
        state.hang = null;
        state.pending.set(key, () => {
          const result = make();
          store.set(key, result);
          state.keyed.set(key, { body, result });
        });
        throw new TypeError('The operation was aborted due to timeout');
      }
      if (refusable && state.refuse?.(call)) {
        const error = new StripeError('This account cannot receive transfers.', { status: 400, type: 'invalid_request_error' });
        state.keyed.set(key, { body, error });
        throw error;
      }
      const result = make();
      store.set(key, result);
      state.keyed.set(key, { body, result });
      lose();
      return result;
    };
    if (method === 'POST' && path === '/transfers') {
      if (state.transfersDown) throw new TypeError('fetch failed');
      return once(state.transfers, () => ({ id: `tr_zz_cof_${state.transfers.size + 1}`, ...params }), { refusable: true });
    }
    const rev = path.match(/^\/transfers\/([^/]+)\/reversals$/);
    if (method === 'POST' && rev) {
      if (state.refuseReversal?.(call)) {
        // As Stripe answers a reversal from an account that cannot be debited.
        const error = new StripeError('Insufficient funds in the account to reverse.', { status: 400, type: 'invalid_request_error', code: 'balance_insufficient' });
        state.keyed.set(key, { body: JSON.stringify([path, params]), error });
        throw error;
      }
      return once(state.reversals, () => ({ id: `trr_zz_cof_${state.reversals.size + 1}`, transfer: decodeURIComponent(rev[1]), ...params }));
    }
    if (method === 'POST' && path === '/refunds') {
      return once(state.refunds, () => {
        if (state.charges[params.charge]) state.charges[params.charge].amount_refunded += params.amount;
        return { id: `re_zz_cof_${state.refunds.size + 1}`, ...params };
      });
    }
    throw new Error(`unexpected Stripe call ${method} ${path}`);
  });
}

/** Stripe's record of the fee's charge, with what it took (its balance transaction). */
const charged = (state, { charge, pi }, { stripeFee = STRIPE_FEE, at = new Date() } = {}) => {
  state.charges[charge] = {
    id: charge, object: 'charge', amount: FEE, amount_refunded: 0, currency: 'usd', payment_intent: pi,
    created: Math.floor(at.getTime() / 1000), balance_transaction: { id: `txn_${charge}`, fee: stripeFee },
  };
};

const posts = (state, path) => state.calls.filter((c) => c.method === 'POST' && c.path === path);
const reversalCalls = (state) => state.calls.filter((c) => c.method === 'POST' && /\/reversals$/.test(c.path));
const feeRow = async (db, id) => (await db.query('SELECT * FROM fee_charges WHERE id = $1::uuid', [id])).rows[0];
/** The fee's shares by kind. */
async function shares(db, feeId) {
  const { rows } = await db.query('SELECT * FROM fee_transfers WHERE fee_charge_id = $1::uuid ORDER BY kind', [feeId]);
  return Object.fromEntries(rows.map((r) => [r.kind, {
    amount: r.amount_cents, destination: r.destination, transferId: r.transfer_id, reversed: r.reversed_cents,
  }]));
}
const ledger = async (db, f, where = 'true') => (await db.query(
  `SELECT owed_to, kind, amount_cents, to_char(period_start, 'YYYY-MM-DD') AS p, fee_charge_id
     FROM holdback_ledger WHERE stylist_id = $1::uuid AND ${where} ORDER BY created_at, kind, owed_to`, [f.stylistId])).rows;
const due = (db, f) => ledgerDue(db, f.stylistId, new Date(), { timeZone: TZ });

/** Settles a fee from its signed event, asserting the webhook took it. */
async function settle(f, state, c, opts) {
  charged(state, c);
  const r = await hook(succeeded(f, c, opts));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r;
}

async function withFixtures(opts, body) {
  const db = pool();
  await cleanup(db);
  const restoreEnv = quietEnv();
  const box = mailbox();
  const state = { box };
  setGoogleReaderForTests(async () => []);
  setGooglePushForTests(async () => ({ id: 'zz' }));
  try {
    const f = await setup(db, opts);
    stripe(state);
    await body(db, f, state);
  } finally {
    setStripeTransport(null);
    box.restore();
    setGoogleReaderForTests(null);
    setGooglePushForTests(null);
    restoreEnv();
    await cleanup(db);
  }
}

// ── Spec cases 1 to 7: the split ─────────────────────────────────────────

test('case 1: commission 60% on $100 sends the stylist 5808 and the salon 3872, once', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    await arrange(db, f, commission);
    const c = await chargingFee(db, f);
    charged(state, c);
    const event = succeeded(f, c);
    const r = await hook(event);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.result, 'settled');

    const [get] = state.calls.filter((x) => x.method === 'GET');
    assert.equal(get.path, `/charges/${c.charge}`);
    assert.deepEqual(get.params.expand, ['balance_transaction'], 'the Stripe fee is read from the charge');

    assert.deepEqual(await shares(db, c.fee.id), {
      salon: { amount: 3872, destination: SALON_ACCT, transferId: 'tr_zz_cof_1', reversed: 0 },
      stylist: { amount: 5808, destination: STYLIST_ACCT, transferId: 'tr_zz_cof_2', reversed: 0 },
    });
    const sent = posts(state, '/transfers');
    assert.equal(sent.length, 2);
    for (const t of sent) {
      assert.equal(t.params.source_transaction, c.charge);
      assert.equal(t.params.transfer_group, `booking_${c.appt.id}`);
      assert.equal(t.params.currency, 'usd');
      assert.equal(t.params.metadata.fee, c.fee.id);
    }
    assert.deepEqual(sent.map((t) => [t.key, t.params.amount, t.params.destination]).sort(), [
      [`fee-${c.fee.id}-salon`, 3872, SALON_ACCT],
      [`fee-${c.fee.id}-stylist`, 5808, STYLIST_ACCT],
    ]);
    const row = await feeRow(db, c.fee.id);
    assert.equal(row.status, 'succeeded');
    assert.equal(row.stripe_fee_cents, STRIPE_FEE);
    assert.equal(row.charge_id, c.charge);
    assert.equal(row.error, null);
    assert.ok(row.charged_at);
    assert.equal((await ledger(db, f)).length, 0, 'a commission stylist owes no rent');

    // Stripe sends it twice (the same event), and again under a new id.
    const twice = await hook(event);
    assert.equal(twice.status, 200);
    assert.equal(twice.body.duplicate, true);
    const again = await hook(succeeded(f, c));
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(posts(state, '/transfers').length, 2, 'no second transfer');
    assert.equal(state.calls.filter((x) => x.method === 'GET').length, 1, 'a settled fee is not read again');
    assert.equal((await ledger(db, f)).length, 0);
  });
});

test('case 2: a booth renter with no rent due gets one transfer of 9680, and the salon none', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    await arrange(db, f, renter(20000));
    // This week's rent, paid at the desk.
    await accrueRent(db, await stylistRow(db, f), new Date(), { timeZone: TZ });
    await db.query(
      `INSERT INTO holdback_ledger (tenant_id, stylist_id, owed_to, kind, period_start, amount_cents)
       VALUES ($1::uuid, $2::uuid, 'salon', 'payment', $3::date, -20000)`, [f.t.id, f.stylistId, day(-2)]);
    assert.equal((await due(db, f)).rentCents, 0);

    const c = await chargingFee(db, f);
    await settle(f, state, c);
    assert.deepEqual(await shares(db, c.fee.id), {
      stylist: { amount: 9680, destination: STYLIST_ACCT, transferId: 'tr_zz_cof_1', reversed: 0 },
    });
    assert.equal(posts(state, '/transfers').length, 1, 'no zero transfer to the salon');
    assert.equal((await ledger(db, f, "kind = 'holdback'")).length, 0);
  });
});

test('case 3: rent $200/week and one $100 fee: 9680 goes to rent, nothing to the stylist, the rest carries', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    await arrange(db, f, renter(20000));
    const c = await chargingFee(db, f);
    await settle(f, state, c);

    assert.deepEqual(await shares(db, c.fee.id), {
      booth_rent: { amount: 9680, destination: SALON_ACCT, transferId: 'tr_zz_cof_1', reversed: 0 },
    });
    const [t] = posts(state, '/transfers');
    assert.equal(t.params.metadata.type, 'booth_rent');
    assert.equal(t.key, `fee-${c.fee.id}-booth_rent`);
    assert.deepEqual((await ledger(db, f, "kind = 'holdback'")).map((r) => [r.amount_cents, r.p]), [[-9680, day(-2)]]);

    const st = await rentStatement(db, f.stylistId, new Date(), { timeZone: TZ });
    assert.deepEqual(st.periods, [{ periodStart: day(-2), owedCents: 20000, withheldCents: 9680 }]);
    assert.equal(st.dueCents, 10320, 'the rest of the rent carries forward');
    assert.equal(st.balanceCents, 10320);
    assert.equal(st.currentPeriodStart, day(-2));
  });
});

test('case 4: carried-forward rent is cleared first, then the stylist is paid; the statement says what is withheld and owed', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    // Last week's rent was part paid at the desk (15000 of 20000), and this week's is owed.
    await arrange(db, f, renter(20000, 'week', day(-9)));
    await accrueRent(db, await stylistRow(db, f), new Date(), { timeZone: TZ });
    await db.query(
      `INSERT INTO holdback_ledger (tenant_id, stylist_id, owed_to, kind, period_start, amount_cents)
       VALUES ($1::uuid, $2::uuid, 'salon', 'payment', $3::date, -15000)`, [f.t.id, f.stylistId, day(-9)]);
    assert.equal((await due(db, f)).rentCents, 25000);

    const one = await chargingFee(db, f);
    await settle(f, state, one);
    assert.deepEqual(Object.keys(await shares(db, one.fee.id)), ['booth_rent']);
    const two = await chargingFee(db, f);
    await settle(f, state, two);
    let st = await rentStatement(db, f.stylistId, new Date(), { timeZone: TZ });
    assert.equal(st.dueCents, 5640, 'still owed after two fees');

    const three = await chargingFee(db, f);
    await settle(f, state, three);
    const s3 = await shares(db, three.fee.id);
    assert.equal(s3.booth_rent.amount, 5640, 'the rent still owed first');
    assert.equal(s3.stylist.amount, 4040, 'then the stylist');
    assert.equal(s3.stylist.destination, STYLIST_ACCT);

    st = await rentStatement(db, f.stylistId, new Date(), { timeZone: TZ });
    assert.deepEqual(st.periods, [
      { periodStart: day(-2), owedCents: 20000, withheldCents: 9680 + 9680 + 5640 },
      { periodStart: day(-9), owedCents: 20000, withheldCents: 15000 },
    ]);
    assert.equal(st.dueCents, 0);
    assert.equal(st.balanceCents, 0);
  });
});

test('case 5: a monthly rent is withheld the same way', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    await arrange(db, f, renter(15000, 'month', day(-3)));
    const one = await chargingFee(db, f);
    await settle(f, state, one);
    assert.deepEqual(await shares(db, one.fee.id), {
      booth_rent: { amount: 9680, destination: SALON_ACCT, transferId: 'tr_zz_cof_1', reversed: 0 },
    });
    assert.equal((await due(db, f)).rentCents, 5320);

    const two = await chargingFee(db, f);
    await settle(f, state, two);
    const s2 = await shares(db, two.fee.id);
    assert.equal(s2.booth_rent.amount, 5320);
    assert.equal(s2.stylist.amount, 4360);
    assert.deepEqual((await ledger(db, f, "kind = 'holdback'")).map((r) => [r.amount_cents, r.p]),
      [[-9680, day(-3)], [-5320, day(-3)]], 'both tagged with the month\'s accrual');
    const st = await rentStatement(db, f.stylistId, new Date(), { timeZone: TZ });
    assert.deepEqual(st.periods, [{ periodStart: day(-3), owedCents: 15000, withheldCents: 15000 }]);
    assert.equal(st.dueCents, 0);
  });
});

test('case 6: switching a stylist to booth rent changes new fees only; each fee splits by its own snapshot', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    const save = (arrangement) => money(f, 'owner', { stylist: SLUG, arrangement });
    assert.equal((await save(commission)).status, 200);
    const before = await chargingFee(db, f);
    assert.deepEqual(before.fee.arrangement, commission);

    const r = await save({ payType: 'booth_renter', rentCents: 20000, rentPeriod: 'week', rentStartsOn: day(0) });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const after = await chargingFee(db, f);
    assert.equal(after.fee.arrangement.payType, 'booth_renter');

    await settle(f, state, before);
    const s1 = await shares(db, before.fee.id);
    assert.deepEqual([s1.stylist.amount, s1.salon.amount, s1.booth_rent], [5808, 3872, undefined],
      'the fee flagged under commission splits as commission');
    assert.equal((await ledger(db, f, `kind = 'holdback' AND fee_charge_id = '${before.fee.id}'`)).length, 0);

    await settle(f, state, after);
    assert.deepEqual(await shares(db, after.fee.id), {
      booth_rent: { amount: 9680, destination: SALON_ACCT, transferId: 'tr_zz_cof_3', reversed: 0 },
    });
  });
});

test('case 7: the stylist flags, the stylist approves (Luis, 2026-12-01: stylist alone), the card is charged, and the split follows the arrangement', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    await arrange(db, f, commission);
    const a = await visit(db, f);
    const flagged = await callRoute(ticketRoute, '/api/staff/appointment', { ref: a.ref, action: 'no_show' }, 'POST', f.cookie.stylist);
    assert.equal(flagged.status, 200, JSON.stringify(flagged.body));
    const { rows: [fee] } = await db.query('SELECT * FROM fee_charges WHERE appointment_id = $1::uuid', [a.id]);
    assert.equal(fee.status, 'pending_review');
    assert.equal(fee.flagged_by, f.stylistUser.id);
    assert.deepEqual(fee.arrangement, commission);

    const pi = 'pi_zz_cof_settle_case7';
    const charge = 'ch_zz_cof_settle_case7';
    state.paymentIntent = (params) => ({ id: pi, object: 'payment_intent', status: 'succeeded', latest_charge: charge, metadata: params.metadata });
    const ok = await money(f, 'stylist', { fee: fee.id, action: 'approve' });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.fee.status, 'charging', 'paid only once Stripe says so');
    const [piCall] = posts(state, '/payment_intents');
    assert.equal(piCall.params.off_session, true);
    assert.equal(piCall.params.amount, FEE);

    await settle(f, state, { fee: { ...fee, attempts: 1 }, pi, charge, appt: a });
    const s = await shares(db, fee.id);
    assert.deepEqual([s.stylist.amount, s.salon.amount], [5808, 3872]);
    assert.equal((await feeRow(db, fee.id)).status, 'succeeded');
  });
});

// ── Finding the fee ──────────────────────────────────────────────────────

test('a success whose approve reply was lost is found by its attempt; a stale one for an earlier attempt settles nothing', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    await arrange(db, f, commission);
    // Attempt 1 was refused, Try again is attempt 2, and its reply never came back.
    const c = await chargingFee(db, f, { attempt: 2, storePi: false });
    const stale = { ...c, pi: 'pi_zz_cof_settle_stale_a1', charge: 'ch_zz_cof_settle_stale_a1' };
    charged(state, stale);
    const r1 = await hook(succeeded(f, stale, { attempt: 1 }));
    assert.equal(r1.status, 200, JSON.stringify(r1.body));
    assert.equal(r1.body.result, 'stale_attempt_paid');
    let row = await feeRow(db, c.fee.id);
    assert.equal(row.status, 'charging', 'an earlier attempt never settles a later one');
    assert.equal(row.payment_intent_id, null);
    assert.equal(row.error, 'stale_attempt_paid', 'the guest paid twice: a person must look');
    assert.equal(state.calls.length, 0, 'not even read from Stripe');
    assert.equal(state.box.mails.length, 1, 'the salon is told');
    assert.ok(state.box.mails[0].text.includes('An earlier try at this fee went through'));
    assert.equal((await hook(succeeded(f, stale, { attempt: 1 }))).status, 200);
    assert.equal(state.box.mails.length, 1, 'once');

    // Metadata that is not the app's own finds nothing.
    const forged = succeeded(f, c);
    forged.data.object.metadata.attempt = '2x';
    assert.equal((await hook(forged)).body.result, 'ignored');

    await settle(f, state, c);
    row = await feeRow(db, c.fee.id);
    assert.equal(row.status, 'succeeded');
    assert.equal(row.payment_intent_id, c.pi, 'the PaymentIntent is kept from then on');
    assert.equal(row.error, 'stale_attempt_paid', 'kept until a person acts');
    assert.equal((await shares(db, c.fee.id)).stylist.amount, 5808);
  });
});

// ── Exactly once ─────────────────────────────────────────────────────────

/** One share's row as stored. */
const shareRow = async (db, feeId, kind) => (await db.query(
  'SELECT * FROM fee_transfers WHERE fee_charge_id = $1::uuid AND kind = $2::text', [feeId, kind])).rows[0];
/** Moves a share's first send (and, unless `tried` is false, the app's last ask) `hours` back. */
const ageShare = (db, feeId, kind, hours, { tried = true } = {}) => db.query(
  `UPDATE fee_transfers SET send_started_at = now() - make_interval(hours => $3::int),
          send_tried_at = CASE WHEN $4::boolean THEN now() - make_interval(hours => $3::int) ELSE now() END
    WHERE fee_charge_id = $1::uuid AND kind = $2::text`, [feeId, kind, hours, tried]);
const listCalls = (state) => state.calls.filter((x) => x.method === 'GET' && x.path === '/transfers');
const sharePosts = (state, kind) => posts(state, '/transfers').filter((t) => t.params.metadata.share === kind);

test('a transfer whose answer was lost: a refund at once sends it again under the same key, Stripe returns it, one transfer', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    await arrange(db, f, renter(5000));
    const c = await chargingFee(db, f);
    charged(state, c);
    // Stripe makes the rent transfer, and the answer never arrives.
    state.cutOff = (call) => call.path === '/transfers' && call.params.metadata.type === 'booth_rent';
    const event = succeeded(f, c);
    const r1 = await hook(event);
    assert.equal(r1.status, 500, 'Stripe is told to send it again');
    const { rows: kept } = await db.query('SELECT 1 FROM stripe_events WHERE id = $1::text', [event.id]);
    assert.equal(kept.length, 0, 'the event is released for the retry');
    let s = await shares(db, c.fee.id);
    assert.equal(s.stylist.transferId, 'tr_zz_cof_2', 'the next share still went, and was kept');
    assert.equal(s.booth_rent.transferId, null, 'not confirmed');
    assert.equal((await feeRow(db, c.fee.id)).error, 'payout_unknown', 'it may have gone: a person can check Stripe');
    const [made] = sharePosts(state, 'booth_rent');
    assert.deepEqual([made.params.metadata.fee, made.params.metadata.share, made.params.metadata.tenant],
      [c.fee.id, 'booth_rent', f.t.id], 'every transfer says whose share it is');

    // A refund straight away sends the same request under the same key;
    // Stripe answers with the transfer it made, and the refund goes on.
    const back = await refund(f, 'owner', c.fee.id, 5000);
    assert.equal(back.status, 200, JSON.stringify(back.body));
    s = await shares(db, c.fee.id);
    assert.equal(s.booth_rent.transferId, 'tr_zz_cof_1', 'the transfer Stripe already made');
    const rent = sharePosts(state, 'booth_rent');
    assert.deepEqual(rent.map((t) => t.key), [`fee-${c.fee.id}-booth_rent`, `fee-${c.fee.id}-booth_rent`], 'the same key');
    assert.deepEqual(rent[1].params, rent[0].params, 'and the same request');
    assert.equal(listCalls(state).length, 0, 'a young share is never looked for in its group');
    assert.deepEqual(reversalCalls(state).map((x) => x.path), ['/transfers/tr_zz_cof_1/reversals', '/transfers/tr_zz_cof_2/reversals']);

    // Stripe's retry of the webhook sends nothing more.
    const r2 = await hook(event);
    assert.equal(r2.status, 200, JSON.stringify(r2.body));
    assert.equal(state.transfers.size, 2, 'one transfer per kind in total');
    assert.equal(posts(state, '/transfers').length, 3, 'two sends and the one retry under its key');
    assert.equal((await ledger(db, f, "kind = 'holdback'")).length, 1, 'one holdback');
    assert.equal((await feeRow(db, c.fee.id)).error, null);
    assert.equal((await hook(event)).body.duplicate, true);
  });
});

test('a transfer whose first request never reached Stripe: the webhook\'s retry sends it under the same key, once', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    await arrange(db, f, commission);
    const c = await chargingFee(db, f);
    charged(state, c);
    state.dropBefore = (call) => call.path === '/transfers' && call.params.metadata.share === 'stylist';
    const event = succeeded(f, c);
    assert.equal((await hook(event)).status, 500);
    assert.equal((await feeRow(db, c.fee.id)).error, 'payout_unknown');

    const r2 = await hook(event);
    assert.equal(r2.status, 200, JSON.stringify(r2.body));
    const row = await shareRow(db, c.fee.id, 'stylist');
    assert.deepEqual([Boolean(row.transfer_id), row.send_error, row.send_unknown], [true, null, null]);
    assert.deepEqual(sharePosts(state, 'stylist').map((t) => t.key), [`fee-${c.fee.id}-stylist`, `fee-${c.fee.id}-stylist`]);
    assert.equal([...state.transfers.values()].filter((t) => t.metadata.share === 'stylist').length, 1, 'one transfer made');
    assert.equal((await feeRow(db, c.fee.id)).error, null);
    assert.equal(listCalls(state).length, 0);
  });
});

test('Stripe still running the first request (409): the share stays unknown, a refund waits; once it finishes it is recorded', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    await arrange(db, f, commission);
    const c = await chargingFee(db, f);
    charged(state, c);
    const key = `fee-${c.fee.id}-stylist`;
    state.hang = (call) => call.path === '/transfers' && call.params.metadata.share === 'stylist';
    const event = succeeded(f, c);
    assert.equal((await hook(event)).status, 500);
    assert.equal([...state.transfers.values()].filter((t) => t.metadata.share === 'stylist').length, 0, 'not made yet');

    const r = await refund(f, 'owner', c.fee.id, 5000);
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.code, 'PAYOUT_IN_FLIGHT');
    assert.equal(posts(state, '/refunds').length, 0, 'nothing refunded');
    let row = await shareRow(db, c.fee.id, 'stylist');
    assert.deepEqual([row.transfer_id, row.send_error, Boolean(row.send_unknown)], [null, null, true], 'still unknown, never "not made"');
    const resend = await money(f, 'owner', { fee: c.fee.id, action: 'resend' });
    assert.equal(resend.status, 200, JSON.stringify(resend.body));
    assert.deepEqual(resend.body.notSent.map((x) => x.share), ['stylist']);
    assert.match(resend.body.notSent[0].reason, /still being sent/);
    assert.equal((await hook(event)).status, 500, 'the webhook too: Stripe sends it again later');
    assert.ok(sharePosts(state, 'stylist').every((t) => t.key === key), 'only ever under its own key');

    state.finish(key);
    assert.equal((await hook(event)).status, 200);
    row = await shareRow(db, c.fee.id, 'stylist');
    assert.ok(row.transfer_id, 'recorded');
    assert.equal(row.transfer_id, state.transfers.get(key).id);
    const ok = await refund(f, 'owner', c.fee.id, 5000);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal([...state.transfers.values()].filter((t) => t.metadata.share === 'stylist').length, 1, 'one transfer in total');
    assert.equal(state.transfers.size, 2);
    assert.equal(listCalls(state).length, 0);
  });
});

test('a transfer made but not listed yet, and Stripe out of reach: under 23 hours it is never taken as not made', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    await arrange(db, f, commission);
    const c = await chargingFee(db, f);
    charged(state, c);
    state.cutOff = (call) => call.path === '/transfers' && call.params.metadata.share === 'stylist';
    const event = succeeded(f, c);
    assert.equal((await hook(event)).status, 500);
    const made = [...state.transfers.values()].find((t) => t.metadata.share === 'stylist');
    state.hidden.add(made.id); // Stripe has it; its list does not show it yet
    state.transfersDown = true;

    const resend = await money(f, 'owner', { fee: c.fee.id, action: 'resend' });
    assert.equal(resend.status, 200, JSON.stringify(resend.body));
    assert.match(resend.body.notSent[0].reason, /could not be reached/);
    assert.equal((await refund(f, 'owner', c.fee.id, 5000)).status, 409);
    assert.equal((await hook(refundedEvent(c, 5000))).status, 500, 'a dashboard refund waits too');
    assert.equal((await hook(event)).status, 500);
    const row = await shareRow(db, c.fee.id, 'stylist');
    assert.equal(row.send_error, null, 'never marked not made');
    assert.ok(row.send_unknown);
    assert.equal(listCalls(state).length, 0, 'the group is not read');

    state.transfersDown = false;
    assert.equal((await hook(event)).status, 200);
    assert.equal((await shareRow(db, c.fee.id, 'stylist')).transfer_id, made.id, 'the transfer Stripe had');
    assert.equal(state.transfers.size, 2);
    assert.equal(posts(state, '/refunds').length, 0);
  });
});

test('a share unknown for 23 hours and not in its group is not made: Resend sends it once under -r1', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    await arrange(db, f, commission);
    const c = await chargingFee(db, f);
    charged(state, c);
    state.dropBefore = (call) => call.path === '/transfers' && call.params.metadata.share === 'stylist';
    assert.equal((await hook(succeeded(f, c))).status, 500);

    // A day old, but the app asked moments ago: that ask may still be running.
    await ageShare(db, c.fee.id, 'stylist', 24, { tried: false });
    const early = await money(f, 'owner', { fee: c.fee.id, action: 'resend' });
    assert.equal(early.status, 200, JSON.stringify(early.body));
    assert.match(early.body.notSent[0].reason, /still being sent/);
    assert.equal(listCalls(state).length, 0);
    assert.equal(sharePosts(state, 'stylist').length, 1, 'and nothing sent under its old key');

    await ageShare(db, c.fee.id, 'stylist', 24);
    const again = await money(f, 'owner', { fee: c.fee.id, action: 'resend' });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.deepEqual(again.body.notSent, []);
    assert.equal(listCalls(state).length, 1, 'looked for in its group');
    assert.deepEqual(sharePosts(state, 'stylist').map((t) => t.key), [`fee-${c.fee.id}-stylist`, `fee-${c.fee.id}-stylist-r1`]);
    assert.equal([...state.transfers.values()].filter((t) => t.metadata.share === 'stylist').length, 1, 'one transfer made');
    assert.equal(again.body.fee.error, null);
    const row = await shareRow(db, c.fee.id, 'stylist');
    assert.deepEqual([row.resend_n, row.send_key, row.send_error], [1, `fee-${c.fee.id}-stylist-r1`, null]);
    assert.equal((await money(f, 'owner', { fee: c.fee.id, action: 'resend' })).body.notSent.length, 0);
    assert.equal(sharePosts(state, 'stylist').length, 2, 'a second Resend sends nothing');
  });
});

test('a share unknown for 23 hours and in its group is recorded from the list, page by page, and not sent again', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    await arrange(db, f, commission);
    const c = await chargingFee(db, f);
    charged(state, c);
    state.pageSize = 1;
    state.cutOff = (call) => call.path === '/transfers' && call.params.metadata.share === 'stylist';
    const event = succeeded(f, c);
    assert.equal((await hook(event)).status, 500);
    await ageShare(db, c.fee.id, 'stylist', 24);
    const back = await refund(f, 'owner', c.fee.id, 5000);
    assert.equal(back.status, 200, JSON.stringify(back.body));
    assert.equal((await shareRow(db, c.fee.id, 'stylist')).transfer_id, 'tr_zz_cof_2');
    assert.ok(listCalls(state).some((x) => x.params.starting_after), 'more than one page read');
    assert.equal(sharePosts(state, 'stylist').length, 1, 'never sent again once the key may be gone');
    assert.equal((await hook(event)).status, 200);
    assert.equal(posts(state, '/transfers').length, 2);
  });
});

test('an unknown share and a dispute won weeks later: settled under its key, never sent under another, one transfer', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    await arrange(db, f, commission);
    const c = await chargingFee(db, f);
    charged(state, c);
    state.cutOff = (call) => call.path === '/transfers' && call.params.metadata.share === 'stylist';
    assert.equal((await hook(succeeded(f, c))).status, 500);
    // The dispute opens before Stripe retries the webhook.
    assert.equal((await hook(disputeEvent('charge.dispute.created', c, 'needs_response'))).status, 200);
    assert.equal(sharePosts(state, 'stylist').length, 1, 'a disputed fee sends nothing, not even a retry');
    const won = await hook(disputeEvent('charge.dispute.closed', c, 'won'));
    assert.equal(won.status, 200, JSON.stringify(won.body));
    const s = await shares(db, c.fee.id);
    assert.ok(s.stylist.transferId, 'the transfer Stripe had is recorded');
    assert.ok(sharePosts(state, 'stylist').every((t) => t.key === `fee-${c.fee.id}-stylist`), 'only under its own key');
    assert.equal([...state.transfers.values()].filter((t) => t.metadata.share === 'stylist').length, 1);
    assert.equal((await feeRow(db, c.fee.id)).status, 'succeeded');
  });
});

test('a lost dispute never sends a young unknown share: it waits, then looks it up once it is a day old', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    await arrange(db, f, commission);
    const c = await chargingFee(db, f);
    charged(state, c);
    state.dropBefore = (call) => call.path === '/transfers' && call.params.metadata.share === 'stylist';
    assert.equal((await hook(succeeded(f, c))).status, 500);
    const lostEvent = () => disputeEvent('charge.dispute.closed', c, 'lost', {
      balance_transactions: [{ id: 'txn_zz_dispute', amount: -FEE, fee: 1500 }],
    });
    const early = await hook(lostEvent());
    assert.equal(early.status, 500, 'Stripe sends it again later');
    assert.equal(sharePosts(state, 'stylist').length, 1, 'no retry from a lost dispute');
    assert.equal(reversalCalls(state).length, 0, 'nothing reversed while a share is unknown');
    assert.notEqual((await feeRow(db, c.fee.id)).status, 'dispute_lost');

    await ageShare(db, c.fee.id, 'stylist', 24);
    const lost = await hook(lostEvent());
    assert.equal(lost.status, 200, JSON.stringify(lost.body));
    assert.deepEqual(reversalCalls(state).map((x) => [x.path, x.params.amount]), [['/transfers/tr_zz_cof_1/reversals', 3872]]);
    const row = await shareRow(db, c.fee.id, 'stylist');
    assert.deepEqual([row.transfer_id, row.send_error, row.reversed_cents], [null, 'not_created', 5808], 'never made: cancelled');
    assert.equal((await feeRow(db, c.fee.id)).status, 'dispute_lost');
    assert.equal(sharePosts(state, 'stylist').length, 1);
  });
});

test('a Resend whose answer is lost, then a later Resend: settled under the same -r1 key, exactly one transfer', { skip }, async () => {
  await withFixtures({ salonAccount: null }, async (db, f, state) => {
    await arrange(db, f, commission);
    const c = await chargingFee(db, f);
    await settle(f, state, c);
    await db.query('UPDATE tenants SET stripe_account_id = $2::text WHERE id = $1::uuid', [f.t.id, SALON_ACCT]);
    state.cutOff = (call) => call.path === '/transfers' && call.params.metadata.share === 'salon';
    const lost = await money(f, 'owner', { fee: c.fee.id, action: 'resend' });
    assert.equal(lost.status, 502, JSON.stringify(lost.body));
    const later = await money(f, 'owner', { fee: c.fee.id, action: 'resend' });
    assert.equal(later.status, 200, JSON.stringify(later.body));
    assert.deepEqual(later.body.notSent, []);
    assert.equal(later.body.fee.error, null);
    assert.ok((await shares(db, c.fee.id)).salon.transferId);
    assert.deepEqual(sharePosts(state, 'salon').map((t) => t.key), [`fee-${c.fee.id}-salon-r1`, `fee-${c.fee.id}-salon-r1`]);
    assert.equal([...state.transfers.values()].filter((t) => t.metadata.share === 'salon').length, 1);
  });
});

test('Stripe out of reach while a share is unknown: Resend says so, a refund waits (409), the webhook throws; then it goes', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    await arrange(db, f, commission);
    const c = await chargingFee(db, f);
    charged(state, c);
    state.cutOff = (call) => call.path === '/transfers' && call.params.metadata.share === 'stylist';
    assert.equal((await hook(succeeded(f, c))).status, 500);
    state.transfersDown = true;
    const resend = await money(f, 'owner', { fee: c.fee.id, action: 'resend' });
    assert.equal(resend.status, 200, JSON.stringify(resend.body));
    assert.deepEqual(resend.body.notSent.map((x) => x.share), ['stylist']);
    assert.match(resend.body.notSent[0].reason, /could not be reached/);
    const r = await refund(f, 'owner', c.fee.id, 5000);
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(posts(state, '/refunds').length, 0);
    const dash = await hook(refundedEvent(c, 5000));
    assert.equal(dash.status, 500, 'Stripe will send it again');
    assert.equal(state.transfers.size, 2, 'nothing made twice');
    assert.ok(sharePosts(state, 'stylist').every((t) => t.key === `fee-${c.fee.id}-stylist`), 'only under its own key');

    state.transfersDown = false;
    const ok = await refund(f, 'owner', c.fee.id, 5000);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.ok((await shares(db, c.fee.id)).stylist.transferId);
    assert.equal(state.transfers.size, 2);
  });
});

test('a process killed after Stripe made a share: the next run gets it back under the same key, one transfer', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    await arrange(db, f, commission);
    const c = await chargingFee(db, f);
    charged(state, c);
    setAfterSendForTests(async (t) => { if (t.kind === 'stylist') throw new Error('killed'); });
    const event = succeeded(f, c);
    try {
      assert.equal((await hook(event)).status, 500);
    } finally {
      setAfterSendForTests(null);
    }
    const row = await shareRow(db, c.fee.id, 'stylist');
    assert.equal(row.transfer_id, null, 'its record went with the kill');
    assert.equal(row.send_unknown, 'sending', 'the marker was committed first');
    assert.ok(row.send_started_at);
    assert.ok((await shares(db, c.fee.id)).salon.transferId, 'the share before it was kept');

    assert.equal((await hook(event)).status, 200);
    assert.equal((await shares(db, c.fee.id)).stylist.transferId, 'tr_zz_cof_2');
    assert.deepEqual(sharePosts(state, 'stylist').map((t) => t.key), [`fee-${c.fee.id}-stylist`, `fee-${c.fee.id}-stylist`]);
    assert.equal(state.transfers.size, 2, 'one transfer each');
  });
});

test('a process killed after the marker and before the send: Stripe\'s retry of the webhook finishes it, no person involved', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    await arrange(db, f, commission);
    const c = await chargingFee(db, f);
    charged(state, c);
    setAfterMarkForTests(async (id) => {
      const { rows: [t] } = await db.query('SELECT kind FROM fee_transfers WHERE id = $1::uuid', [id]);
      if (t.kind === 'stylist') throw new Error('killed');
    });
    const event = succeeded(f, c);
    try {
      assert.equal((await hook(event)).status, 500);
    } finally {
      setAfterMarkForTests(null);
    }
    const row = await shareRow(db, c.fee.id, 'stylist');
    assert.deepEqual([row.transfer_id, row.send_unknown, row.send_error], [null, 'sending', null]);
    assert.equal(sharePosts(state, 'stylist').length, 0, 'Stripe never heard of it');

    assert.equal((await hook(event)).status, 200);
    assert.ok((await shareRow(db, c.fee.id, 'stylist')).transfer_id);
    assert.deepEqual(sharePosts(state, 'stylist').map((t) => t.key), [`fee-${c.fee.id}-stylist`]);
    assert.equal(state.transfers.size, 2);
    assert.equal((await feeRow(db, c.fee.id)).error, null);
  });
});

test('a reconcile between the marker and the send finishes it under the same key, and the send stands down', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    await arrange(db, f, commission);
    const c = await chargingFee(db, f);
    charged(state, c);
    let during = null;
    let once = false;
    setAfterMarkForTests(async (id) => {
      const { rows: [t] } = await db.query('SELECT kind FROM fee_transfers WHERE id = $1::uuid', [id]);
      // Once only: a Resend that sent something itself would come back here.
      if (t.kind !== 'stylist' || once) return;
      once = true;
      during = await money(f, 'owner', { fee: c.fee.id, action: 'resend' });
    });
    try {
      const r = await hook(succeeded(f, c));
      assert.equal(r.status, 200, JSON.stringify(r.body));
    } finally {
      setAfterMarkForTests(null);
    }
    assert.equal(during.status, 200, JSON.stringify(during.body));
    assert.deepEqual(during.body.notSent, []);
    const row = await shareRow(db, c.fee.id, 'stylist');
    assert.deepEqual([Boolean(row.transfer_id), row.send_error, row.send_unknown], [true, null, null], 'never taken as not made');
    assert.deepEqual(sharePosts(state, 'stylist').map((t) => t.key), [`fee-${c.fee.id}-stylist`]);
    assert.equal(state.transfers.size, 2);
  });
});

test('Stripe refusing a reused key is an unknown outcome, never a refusal', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    await arrange(db, f, commission);
    const c = await chargingFee(db, f);
    charged(state, c);
    // Something already used this share's key with other figures.
    state.keyed.set(`fee-${c.fee.id}-stylist`, { body: 'other figures' });
    assert.equal((await hook(succeeded(f, c))).status, 500);
    const { rows: [row] } = await db.query(
      "SELECT send_error, send_unknown FROM fee_transfers WHERE fee_charge_id = $1::uuid AND kind = 'stylist'", [c.fee.id]);
    assert.equal(row.send_error, null, 'not read as refused');
    assert.match(row.send_unknown, /same parameters/);
    assert.equal((await feeRow(db, c.fee.id)).error, 'payout_unknown');
  });
});

test('a salon with no Stripe account: its share waits unsent and the fee says payout_pending', { skip }, async () => {
  await withFixtures({ salonAccount: null }, async (db, f, state) => {
    await arrange(db, f, commission);
    const c = await chargingFee(db, f);
    await settle(f, state, c);
    assert.deepEqual(await shares(db, c.fee.id), {
      salon: { amount: 3872, destination: null, transferId: null, reversed: 0 },
      stylist: { amount: 5808, destination: STYLIST_ACCT, transferId: 'tr_zz_cof_1', reversed: 0 },
    });
    assert.equal(posts(state, '/transfers').length, 1);
    const row = await feeRow(db, c.fee.id);
    assert.equal(row.status, 'succeeded');
    assert.equal(row.error, 'payout_pending');
    const shown = await callRoute(moneyRoute, `/api/staff/money?fee=${c.fee.id}`, null, 'GET', f.cookie.owner);
    assert.equal(shown.body.fee.error, 'payout_pending');
  });
});

test('a fee flagged before the stylist had an arrangement pays nothing out and says why', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    const c = await chargingFee(db, f);
    assert.equal(c.fee.arrangement, null);
    const r = await settle(f, state, c);
    assert.equal(r.body.result, 'no_arrangement');
    assert.deepEqual(await shares(db, c.fee.id), {});
    assert.equal(posts(state, '/transfers').length, 0, 'the money stays on the platform');
    const row = await feeRow(db, c.fee.id);
    assert.deepEqual([row.status, row.error, row.stripe_fee_cents], ['succeeded', 'no_arrangement', STRIPE_FEE]);
    assert.equal((await hook(succeeded(f, c))).body.result, 'settled', 'a resent event does nothing more');
    assert.equal(posts(state, '/transfers').length, 0);
  });
});

test('with STRIPE_PAYOUTS off a paid fee is recorded but never split: no shares, no ledger, no transfer', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    await arrange(db, f, commission);
    const c = await chargingFee(db, f);
    delete process.env.STRIPE_PAYOUTS;
    try {
      const r = await settle(f, state, c);
      assert.equal(r.body.result, 'payouts_off');
      const row = await feeRow(db, c.fee.id);
      assert.deepEqual([row.status, row.error, row.stripe_fee_cents, row.charge_id], ['succeeded', 'payouts_off', STRIPE_FEE, c.charge]);
      assert.ok(row.charged_at);
      assert.deepEqual(await shares(db, c.fee.id), {});
      assert.deepEqual(await ledger(db, f, `fee_charge_id = '${c.fee.id}'::uuid`), []);
      assert.equal(posts(state, '/transfers').length, 0);
      assert.equal((await hook(succeeded(f, c))).body.result, 'settled', 'a resent event does nothing more');
      assert.equal(posts(state, '/transfers').length, 0);
    } finally { process.env.STRIPE_PAYOUTS = 'on'; }
  });
});

test('with STRIPE_PAYOUTS on the same fee is split', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    await arrange(db, f, commission);
    const c = await chargingFee(db, f);
    const r = await settle(f, state, c);
    assert.equal(r.body.result, 'settled');
    const s = await shares(db, c.fee.id);
    assert.deepEqual([s.stylist.amount, s.salon.amount], [5808, 3872]);
    assert.equal(posts(state, '/transfers').length, 2);
  });
});

// ── Stripe pricing the charge a moment late (sandbox run, 2026-11-27) ─────

/** Makes the charge answer with no balance transaction for its first `misses` reads. */
function pricedLate(state, charge, misses) {
  const ch = state.charges[charge];
  const bt = ch.balance_transaction;
  let reads = 0;
  Object.defineProperty(ch, 'balance_transaction', {
    get: () => { reads += 1; return reads <= misses ? null : bt; }, enumerable: true, configurable: true,
  });
}
const chargeReads = (state, charge) => state.calls.filter((x) => x.method === 'GET' && x.path === `/charges/${charge}`).length;

/** The signed event Stripe sends once it has priced the charge. */
const chargeUpdated = (c) => ({
  id: eventId(), type: 'charge.updated',
  data: { object: { id: c.charge, object: 'charge', status: 'succeeded', payment_intent: c.pi, balance_transaction: `txn_${c.charge}` } },
});

test('a charge Stripe has not priced yet is read again a moment later, and the fee settles on the first event', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    setFeeReadWaitsForTests([1, 1, 1]);
    try {
      await arrange(db, f, commission);
      const c = await chargingFee(db, f);
      charged(state, c);
      pricedLate(state, c.charge, 2);
      const r = await hook(succeeded(f, c));
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.result, 'settled');
      assert.equal(chargeReads(state, c.charge), 3, 'read until Stripe said what it cost');
      assert.equal((await feeRow(db, c.fee.id)).stripe_fee_cents, STRIPE_FEE);
    } finally { setFeeReadWaitsForTests(null); }
  });
});

test('the fee row is not locked while the charge is read again (no database connection held across the waits)', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    // Long enough for each probe below to reach the database before the read
    // ends: with 1 ms the settle could lock the row first and the probe would
    // report a lock that was taken after the waits (a race in the test).
    setFeeReadWaitsForTests([200, 200, 200]);
    try {
      await arrange(db, f, commission);
      const c = await chargingFee(db, f);
      charged(state, c);
      pricedLate(state, c.charge, 2);
      // Each unpriced read tries the fee row from a connection of its own
      // (not the app's pool, where it could queue until the lock is gone)
      // without waiting: '55P03' means the settle held its lock across the read.
      const probe = new pg.Client({ connectionString: process.env.DATABASE_URL });
      await probe.connect();
      after(() => probe.end().catch(() => {}));
      const probes = [];
      const ch = state.charges[c.charge];
      const inner = Object.getOwnPropertyDescriptor(ch, 'balance_transaction').get;
      Object.defineProperty(ch, 'balance_transaction', {
        get: () => {
          const bt = inner();
          if (!bt) {
            probes.push(probe.query('SELECT id FROM fee_charges WHERE id = $1::uuid FOR UPDATE NOWAIT', [c.fee.id])
              .then(() => 'free', (e) => e.code));
          }
          return bt;
        },
        enumerable: true, configurable: true,
      });
      const r = await hook(succeeded(f, c));
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.result, 'settled');
      assert.equal(probes.length, 2, 'two unpriced reads');
      assert.deepEqual(await Promise.all(probes), ['free', 'free'], 'no lock held while waiting on Stripe');
      assert.equal((await feeRow(db, c.fee.id)).stripe_fee_cents, STRIPE_FEE);
    } finally { setFeeReadWaitsForTests(null); }
  });
});

test('still unpriced after the waits: the event is refused for a retry, and charge.updated settles it once', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    setFeeReadWaitsForTests([1, 1]);
    try {
      await arrange(db, f, commission);
      const c = await chargingFee(db, f);
      charged(state, c);
      pricedLate(state, c.charge, 3);
      const first = await hook(succeeded(f, c));
      assert.equal(first.status, 500, 'Stripe is asked to send it again');
      const waiting = await feeRow(db, c.fee.id);
      assert.deepEqual([waiting.status, waiting.stripe_fee_cents], ['charging', null], 'nothing guessed, nothing sent');
      assert.equal(posts(state, '/transfers').length, 0);

      state.intents[c.pi] = { id: c.pi, object: 'payment_intent', status: 'succeeded', amount: FEE, currency: 'usd',
        latest_charge: c.charge, metadata: succeeded(f, c).data.object.metadata };
      const r = await hook(chargeUpdated(c));
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.result, 'settled');
      assert.equal((await feeRow(db, c.fee.id)).stripe_fee_cents, STRIPE_FEE);
      assert.equal(posts(state, '/transfers').length, 2);

      assert.equal((await hook(chargeUpdated(c))).body.result, 'ignored', 'a later charge.updated does nothing');
      assert.equal(posts(state, '/transfers').length, 2);
    } finally { setFeeReadWaitsForTests(null); }
  });
});

test('charge.updated for a charge that is not one of this app\'s fees is ignored, and Stripe is not asked', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    const r = await hook(chargeUpdated({ charge: 'ch_zz_cof_not_ours', pi: 'pi_zz_cof_not_ours' }));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.result, 'ignored');
    assert.equal(state.calls.length, 0);
  });
});

test('Luis\'s rule with payouts off: a full refund still puts Stripe\'s kept fee on the stylist, and nothing is reversed', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    await arrange(db, f, commission);
    const c = await chargingFee(db, f);
    delete process.env.STRIPE_PAYOUTS;
    try {
      assert.equal((await settle(f, state, c)).body.result, 'payouts_off');
      const r = await refund(f, 'owner', c.fee.id, FEE);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(reversalCalls(state).length, 0, 'nothing was sent, so nothing is taken back');
      assert.deepEqual((await ledger(db, f, "kind = 'refund_fee'")).map((x) => [x.owed_to, x.amount_cents]),
        [['platform', STRIPE_FEE]], 'the stylist carries the kept fee (Luis, 2026-11-28)');
    } finally { process.env.STRIPE_PAYOUTS = 'on'; }
  });
});

test('after a schedule change, the holdback is tagged with an accrual that exists', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    await arrange(db, f, renter(20000, 'week', day(-3)));
    await accrueRent(db, await stylistRow(db, f), new Date(), { timeZone: TZ });
    // Weekly to monthly, from an earlier day of the month: the period the new
    // schedule names now was never accrued (the weekly one still covers today).
    await db.query("UPDATE stylists SET rent_period = 'month', rent_starts_on = $2::date WHERE id = $1::uuid", [f.stylistId, day(-10)]);
    const named = periodStartFor(await stylistRow(db, f), new Date(), { timeZone: TZ });
    assert.equal(named, day(-10));
    const c = await chargingFee(db, f);
    await settle(f, state, c);
    const accruals = (await ledger(db, f, "kind = 'accrual'")).map((r) => r.p);
    assert.deepEqual(accruals, [day(-3)], 'nothing accrued for the new schedule yet');
    const [h] = await ledger(db, f, "kind = 'holdback'");
    assert.equal(h.amount_cents, -9680);
    assert.equal(h.p, day(-3), 'the accrual holding the charge, not the period the schedule names');
  });
});

// ── Refunds ──────────────────────────────────────────────────────────────

test('case 8: a half refund reverses both transfers by half and restores the rent; the rest from Stripe\'s dashboard completes it', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    await arrange(db, f, renter(5000));
    const c = await chargingFee(db, f);
    await settle(f, state, c);
    assert.deepEqual([(await shares(db, c.fee.id)).booth_rent.amount, (await shares(db, c.fee.id)).stylist.amount], [5000, 4680]);
    assert.equal((await due(db, f)).rentCents, 0);

    assert.equal((await refund(f, 'manager', c.fee.id, 5000)).status, 403, 'managers do not refund');
    assert.equal((await refund(f, 'owner', c.fee.id, 0)).status, 400);
    assert.equal((await refund(f, 'owner', c.fee.id, FEE + 1)).status, 400, 'no more than was charged');
    assert.equal(posts(state, '/refunds').length, 0);

    const r = await refund(f, 'owner', c.fee.id, 5000);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.fee.refundedCents, 5000);
    assert.equal(r.body.fee.status, 'succeeded', 'part refunded is still paid');
    const [re] = posts(state, '/refunds');
    assert.deepEqual([re.params.charge, re.params.amount, re.key], [c.charge, 5000, `fee-${c.fee.id}-refund-5000`]);
    assert.deepEqual(reversalCalls(state).map((x) => [x.path, x.params.amount, x.key]), [
      ['/transfers/tr_zz_cof_1/reversals', 2500, `fee-${c.fee.id}-reverse-booth_rent-5000`],
      ['/transfers/tr_zz_cof_2/reversals', 2340, `fee-${c.fee.id}-reverse-stylist-5000`],
    ]);
    let s = await shares(db, c.fee.id);
    assert.deepEqual([s.booth_rent.reversed, s.stylist.reversed], [2500, 2340]);
    assert.deepEqual((await ledger(db, f, "kind IN ('restore', 'refund_fee')")).map((x) => [x.owed_to, x.kind, x.amount_cents, x.p]), [
      ['platform', 'refund_fee', 160, day(-2)],
      ['salon', 'restore', 2500, day(-2)],
    ]);
    assert.deepEqual(await due(db, f), { rentCents: 2500, platformCents: 160 });

    // That refund's own charge.refunded books nothing more.
    const refunded = (amountRefunded) => ({
      id: eventId(), type: 'charge.refunded',
      data: { object: { id: c.charge, object: 'charge', amount: FEE, amount_refunded: amountRefunded, payment_intent: c.pi } },
    });
    const own = await hook(refunded(5000));
    assert.equal(own.status, 200, JSON.stringify(own.body));
    assert.equal(reversalCalls(state).length, 2);

    // The rest, refunded in Stripe's own dashboard.
    const dash = await hook(refunded(FEE));
    assert.equal(dash.status, 200, JSON.stringify(dash.body));
    assert.equal(posts(state, '/refunds').length, 1, 'the app made no refund of its own for it');
    assert.deepEqual(reversalCalls(state).slice(2).map((x) => [x.params.amount, x.key]), [
      [2500, `fee-${c.fee.id}-reverse-booth_rent-10000`],
      [2340, `fee-${c.fee.id}-reverse-stylist-10000`],
    ]);
    s = await shares(db, c.fee.id);
    assert.deepEqual([s.booth_rent.reversed, s.stylist.reversed], [5000, 4680], 'fully taken back');
    const row = await feeRow(db, c.fee.id);
    assert.equal(row.refunded_cents, FEE);
    assert.equal(row.status, 'refunded');
    assert.deepEqual(await due(db, f), { rentCents: 5000, platformCents: 320 }, 'the rent is owed again, and the Stripe fee is the stylist\'s');
    assert.equal((await refund(f, 'owner', c.fee.id, 1)).status, 409, 'nothing left to refund');
  });
});

test('Luis\'s refund case: a half refund charges the stylist half the Stripe fee, withheld on the platform from their next fee', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    await arrange(db, f, commission);
    const first = await chargingFee(db, f);
    await settle(f, state, first);
    const r = await refund(f, 'owner', first.fee.id, 5000);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(reversalCalls(state).map((x) => x.params.amount), [1936, 2904], 'salon 3872 and stylist 5808, by half');
    assert.deepEqual((await ledger(db, f, "kind = 'refund_fee'")).map((x) => [x.owed_to, x.amount_cents]), [['platform', 160]]);
    assert.equal((await due(db, f)).platformCents, 160);

    const next = await chargingFee(db, f);
    await settle(f, state, next);
    const s = await shares(db, next.fee.id);
    assert.deepEqual([s.stylist.amount, s.salon.amount], [5808 - 160, 3872], 'kept on the platform, not transferred');
    assert.deepEqual((await ledger(db, f, `fee_charge_id = '${next.fee.id}'`)).map((x) => [x.owed_to, x.kind, x.amount_cents]),
      [['platform', 'refund_fee', -160]]);
    assert.equal((await due(db, f)).platformCents, 0);
  });
});

test('a refund whose share reversal loses its answer stands; the same press again is refused; the webhook settles it without reversing twice', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    await arrange(db, f, commission);
    const c = await chargingFee(db, f);
    await settle(f, state, c);
    // Stripe reverses the stylist's share and the answer is lost.
    state.cutOff = (call) => /\/reversals$/.test(call.path) && call.params.amount === 2904;
    const r1 = await refund(f, 'owner', c.fee.id, 5000);
    assert.equal(r1.status, 502, JSON.stringify(r1.body));
    assert.match(r1.body.error, /The refund went through/);
    let row = await feeRow(db, c.fee.id);
    assert.deepEqual([row.refunded_cents, row.refund_target_cents], [5000, null], 'the refund is booked and stands');
    let s = await shares(db, c.fee.id);
    assert.deepEqual([s.salon.reversed, s.stylist.reversed], [1936, 2904], 'both shares owe it back');

    // The same press, from the same screen (it showed nothing refunded yet).
    const r2 = await refund(f, 'owner', c.fee.id, 5000, 0);
    assert.equal(r2.status, 409, JSON.stringify(r2.body));
    assert.match(r2.body.error, /now has \$50\.00 refunded, not \$0\.00/);
    assert.equal(state.refunds.size, 1, 'one refund at Stripe');

    // Stripe's charge.refunded: the stylist's reversal is found already made.
    const w = await hook(refundedEvent(c, 5000));
    assert.equal(w.status, 200, JSON.stringify(w.body));
    assert.equal(w.body.result, 'already');
    assert.equal(state.reversals.size, 2, 'one reversal of each share at Stripe');
    assert.equal(reversalCalls(state).length, 2, 'the lost one was never asked for again');
    const { rows } = await db.query(
      'SELECT kind, reverse_settled_cents, reversed_cents FROM fee_transfers WHERE fee_charge_id = $1::uuid ORDER BY kind', [c.fee.id]);
    assert.deepEqual(rows.map((r) => [r.kind, r.reverse_settled_cents]), [['salon', 1936], ['stylist', 2904]]);
    assert.equal((await ledger(db, f, "kind = 'refund_fee'")).length, 1);
    row = await feeRow(db, c.fee.id);
    assert.equal(row.refunded_cents, 5000);
  });
});

test('two identical refund presses give one refund', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    await arrange(db, f, commission);
    const c = await chargingFee(db, f);
    await settle(f, state, c);
    const [a, b] = await Promise.all([refund(f, 'owner', c.fee.id, 3000, 0), refund(f, 'owner', c.fee.id, 3000, 0)]);
    assert.deepEqual([a.status, b.status].sort(), [200, 409], JSON.stringify([a.body, b.body]));
    assert.equal(state.refunds.size, 1);
    assert.equal((await feeRow(db, c.fee.id)).refunded_cents, 3000);
    assert.equal((await refundDirect(f, 'owner', c.fee.id, 100)).status, 400,
      'the refunded total shown is required');
  });
});

test('a share Stripe will not take back: the refund stands, the stylist owes it as an adjustment, the salon is told once, and nothing is reversed twice', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    await arrange(db, f, renter(5000));
    const c = await chargingFee(db, f);
    await settle(f, state, c);
    // Booth rent 5000 to the salon, 4680 to the stylist; the salon's
    // account and the stylist's both refuse to be debited.
    state.refuseReversal = () => true;
    const r = await refund(f, 'owner', c.fee.id, 5000);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.fee.refundedCents, 5000, 'the guest\'s refund stands');
    assert.equal(state.refunds.size, 1);
    const { rows } = await db.query(
      `SELECT kind, reversed_cents, reverse_settled_cents, reverse_refused_cents, reverse_error FROM fee_transfers
        WHERE fee_charge_id = $1::uuid ORDER BY kind`, [c.fee.id]);
    assert.deepEqual(rows.map((x) => [x.kind, x.reversed_cents, x.reverse_settled_cents, x.reverse_refused_cents]),
      [['booth_rent', 2500, 2500, 2500], ['stylist', 2340, 2340, 2340]]);
    assert.ok(rows.every((x) => /Insufficient funds/.test(x.reverse_error)));
    assert.deepEqual((await ledger(db, f, "kind = 'adjustment'")).map((x) => [x.owed_to, x.amount_cents]).sort(),
      [['platform', 2340], ['salon', -2500]].sort(), 'the stylist owes the platform; the rent the salon kept stands as paid');
    // The rent restore and its offset cancel: what the salon kept is the rent.
    assert.deepEqual(await due(db, f), { rentCents: 0, platformCents: 160 + 2340 });
    const told = state.box.mails.filter((m) => /could not be taken back/.test(m.subject));
    assert.equal(told.length, 2, 'one alert for each share');

    // The webhook for the same refund, and again: nothing more is asked of Stripe or written.
    const before = reversalCalls(state).length;
    for (let i = 0; i < 2; i += 1) assert.equal((await hook(refundedEvent(c, 5000))).status, 200);
    assert.equal(reversalCalls(state).length, before, 'never asked again');
    assert.equal((await ledger(db, f, "kind = 'adjustment'")).length, 2);
    assert.equal(state.box.mails.filter((m) => /could not be taken back/.test(m.subject)).length, 2, 'still one alert each');
  });
});

test('a reversal partly made at Stripe before a crash is finished by the difference only', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    await arrange(db, f, commission);
    const c = await chargingFee(db, f);
    await settle(f, state, c);
    const s0 = await shares(db, c.fee.id);
    // Booked as a full refund (both shares owe all back), and Stripe had
    // already taken 1000 of the stylist's back before the process died.
    await db.query(`UPDATE fee_transfers SET reversed_cents = amount_cents WHERE fee_charge_id = $1::uuid`, [c.fee.id]);
    await db.query("UPDATE fee_charges SET refunded_cents = amount_cents, status = 'refunded' WHERE id = $1::uuid", [c.fee.id]);
    state.reversedElsewhere = { [s0.stylist.transferId]: 1000 };
    state.charges[c.charge].amount_refunded = FEE;
    const w = await hook(refundedEvent(c, FEE));
    assert.equal(w.status, 200, JSON.stringify(w.body));
    assert.deepEqual(reversalCalls(state).map((x) => [x.path, x.params.amount]).sort(), [
      [`/transfers/${s0.salon.transferId}/reversals`, 3872],
      [`/transfers/${s0.stylist.transferId}/reversals`, 5808 - 1000],
    ].sort());
    assert.equal((await hook(refundedEvent(c, FEE))).status, 200);
    assert.equal(reversalCalls(state).length, 2, 'once');
  });
});

test('a dispute opened after it was already won does not freeze the fee again', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    await arrange(db, f, commission);
    const c = await chargingFee(db, f);
    await settle(f, state, c);
    const dp = `dp_zz_cof_settle_${c.fee.id.slice(0, 8)}`;
    assert.equal((await hook(disputeEvent('charge.dispute.closed', c, 'won'))).status, 200);
    state.disputes[dp] = { id: dp, status: 'won' };
    const late = await hook(disputeEvent('charge.dispute.created', c, 'needs_response'));
    assert.equal(late.status, 200, JSON.stringify(late.body));
    assert.equal(late.body.result, 'closed_already');
    assert.equal((await feeRow(db, c.fee.id)).status, 'succeeded');
  });
});

test('the stand-in Stripe keeps a key\'s answer as Stripe does', async () => {
  const state = {};
  stripe(state);
  try {
    const send = (amountCents, idempotencyKey = 'zz-key-1', destination = STYLIST_ACCT) => createTransfer({
      amountCents, destination, idempotencyKey, group: 'booking_zz', sourceTransaction: 'ch_zz',
    });
    const first = await send(5680);
    assert.equal((await send(5680)).id, first.id, 'the same request: the answer it got');
    assert.equal(state.transfers.size, 1);
    await assert.rejects(send(2840), (e) => e instanceof StripeError && e.status === 400 && e.type === 'idempotency_error',
      'the same key with another amount is refused');
    state.refuse = () => true;
    await assert.rejects(send(100, 'zz-key-2'), (e) => e.type === 'invalid_request_error');
    state.refuse = null;
    await assert.rejects(send(100, 'zz-key-2'), (e) => e.type === 'invalid_request_error', 'a refusal is kept under its key');
    assert.ok((await send(100, 'zz-key-3')).id, 'a fresh key is a fresh request');
  } finally {
    setStripeTransport(null);
  }
});

// ── Fix round 1 ──────────────────────────────────────────────────────────

const refundedEvent = (c, amountRefunded) => ({
  id: eventId(), type: 'charge.refunded',
  data: { object: { id: c.charge, object: 'charge', amount: FEE, amount_refunded: amountRefunded, payment_intent: c.pi } },
});

test('a refund whose answer was lost, then booked by its webhook, is not made again; another salon\'s fee is not found', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    await arrange(db, f, commission);
    const c = await chargingFee(db, f);
    await settle(f, state, c);
    // Stripe refunds, and the answer never arrives.
    state.cutOff = (call) => call.path === '/refunds';
    const r1 = await refund(f, 'owner', c.fee.id, 5000);
    assert.equal(r1.status, 502, JSON.stringify(r1.body));
    let row = await feeRow(db, c.fee.id);
    assert.deepEqual([row.refunded_cents, row.refund_target_cents], [0, 5000]);

    // Stripe's webhook for it arrives first and books it.
    const w = await hook(refundedEvent(c, 5000));
    assert.equal(w.status, 200, JSON.stringify(w.body));
    assert.equal(w.body.result, 'refund');
    assert.equal((await feeRow(db, c.fee.id)).refunded_cents, 5000);

    // The owner presses Refund again.
    const r2 = await refund(f, 'owner', c.fee.id, 5000);
    assert.equal(r2.status, 409, JSON.stringify(r2.body));
    assert.equal(r2.body.error, 'That refund already went through.');
    assert.equal(state.refunds.size, 1, 'no second refund at Stripe');
    assert.equal(posts(state, '/refunds').length, 1);
    assert.equal(reversalCalls(state).length, 2, 'reversed once');
    row = await feeRow(db, c.fee.id);
    assert.deepEqual([row.refunded_cents, row.refund_target_cents], [5000, null]);

    // A real second half, asked for after that, goes.
    const r3 = await refund(f, 'owner', c.fee.id, 5000);
    assert.equal(r3.status, 200, JSON.stringify(r3.body));
    assert.equal(state.refunds.size, 2);
    assert.equal(r3.body.fee.status, 'refunded');

    // Another salon's owner cannot reach this fee at all.
    const { rows: [tb] } = await db.query(
      `INSERT INTO tenants (slug, name, timezone) VALUES ('${TENANT}-b', 'ZZ Cof Settle B', $1::text) RETURNING id`, [TZ]);
    const { rows: [ob] } = await db.query(
      `INSERT INTO staff_users (tenant_id, email, password_hash, name, role, onboarded_at)
       VALUES ($1::uuid, $2::text, 'x', 'ZZ Cof Settle B owner', 'owner', now()) RETURNING *`, [tb.id, `${TENANT}-b-owner@example.com`]);
    const other = await callRoute(moneyRoute, '/api/staff/money', { fee: c.fee.id, action: 'refund', amountCents: 100, expectedRefundedCents: 10000, reason: 'ZZ' },
      'PATCH', await sessionFor(ob));
    assert.equal(other.status, 404, JSON.stringify(other.body));
    assert.equal(state.refunds.size, 2);
  });
});

test('a refund made in Stripe\'s dashboard, its webhook not heard yet, is booked when the console asks, and not made again', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    await arrange(db, f, commission);
    const c = await chargingFee(db, f);
    await settle(f, state, c);
    state.charges[c.charge].amount_refunded = 3000;
    const r = await refund(f, 'owner', c.fee.id, 3000);
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.error, 'That refund already went through.');
    assert.equal(posts(state, '/refunds').length, 0);
    assert.deepEqual(reversalCalls(state).map((x) => x.params.amount), [1162, 1742], 'booked: salon and stylist by 30%');
    assert.equal((await feeRow(db, c.fee.id)).refunded_cents, 3000);
    assert.equal((await hook(refundedEvent(c, 3000))).body.result, 'already');
  });
});

test('a guest charged on a waived fee: the fee says so, the salon is told once, and a dashboard refund on it is left alone', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    await arrange(db, f, commission);
    const c = await chargingFee(db, f);
    await db.query("UPDATE fee_charges SET status = 'waived' WHERE id = $1::uuid", [c.fee.id]);
    charged(state, c);
    const r = await hook(succeeded(f, c));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.result, 'paid_after_waive');
    let row = await feeRow(db, c.fee.id);
    assert.deepEqual([row.status, row.error, row.stripe_fee_cents], ['waived', 'paid_after_waive', null]);
    assert.equal(posts(state, '/transfers').length, 0, 'nothing paid out');
    assert.equal(state.box.mails.length, 1);
    const [mail] = state.box.mails;
    assert.equal(mail.to, INBOX);
    assert.ok(mail.subject.includes(c.appt.ref));
    assert.ok(mail.text.includes('The fee had been waived'));
    assert.equal(`${mail.subject}\n${mail.text}\n${mail.html}`.includes('4242'), false, 'no card details');

    assert.equal((await hook(succeeded(f, c))).status, 200, 'sent again under a new id');
    assert.equal(state.box.mails.length, 1, 'told once');

    const w = await hook(refundedEvent(c, FEE));
    assert.equal(w.status, 200, 'never a 500 that Stripe would retry for days');
    assert.equal(w.body.result, 'ignored');
    row = await feeRow(db, c.fee.id);
    assert.equal(row.refunded_cents, 0);
  });
});

test('Try again cancels the old payment still waiting on the guest; a waive does too; a cancel that fails blocks neither', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    await arrange(db, f, commission);
    const c = await chargingFee(db, f);
    await db.query("UPDATE fee_charges SET status = 'requires_action' WHERE id = $1::uuid", [c.fee.id]);
    state.intents[c.pi] = { id: c.pi, object: 'payment_intent', status: 'requires_action' };
    state.paymentIntent = (params) => ({ id: 'pi_zz_cof_settle_retry', object: 'payment_intent', status: 'processing', metadata: params.metadata });
    const r = await money(f, 'stylist', { fee: c.fee.id, action: 'retry' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(state.calls.map((x) => `${x.method} ${x.path}`),
      [`GET /payment_intents/${c.pi}`, `POST /payment_intents/${c.pi}/cancel`, 'POST /payment_intents'],
      'the old one is cancelled before the new charge');
    assert.equal(state.intents[c.pi].status, 'canceled');
    assert.equal((await feeRow(db, c.fee.id)).payment_intent_id, 'pi_zz_cof_settle_retry');

    const w = await chargingFee(db, f);
    await db.query("UPDATE fee_charges SET status = 'failed' WHERE id = $1::uuid", [w.fee.id]);
    state.intents[w.pi] = { id: w.pi, object: 'payment_intent', status: 'requires_payment_method' };
    assert.equal((await money(f, 'stylist', { fee: w.fee.id, action: 'waive' })).status, 200);
    assert.equal(state.intents[w.pi].status, 'canceled');

    // One that has gone through is never cancelled.
    const paid = await chargingFee(db, f);
    await db.query("UPDATE fee_charges SET status = 'failed' WHERE id = $1::uuid", [paid.fee.id]);
    state.intents[paid.pi] = { id: paid.pi, object: 'payment_intent', status: 'succeeded' };
    assert.equal((await money(f, 'stylist', { fee: paid.fee.id, action: 'waive' })).status, 200);
    assert.equal(state.calls.filter((x) => x.path === `/payment_intents/${paid.pi}/cancel`).length, 0);

    const x = await chargingFee(db, f);
    await db.query("UPDATE fee_charges SET status = 'failed' WHERE id = $1::uuid", [x.fee.id]);
    state.intentsDown = true;
    const down = await money(f, 'stylist', { fee: x.fee.id, action: 'waive' });
    assert.equal(down.status, 200, JSON.stringify(down.body));
    assert.equal((await feeRow(db, x.fee.id)).status, 'waived');
  });
});

test('a share Stripe refuses for good does not hold up a refund; Resend sends what is still owed once, after the stylist fixes it', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    await arrange(db, f, commission);
    const c = await chargingFee(db, f);
    state.refuse = (call) => call.path === '/transfers' && call.params.destination === STYLIST_ACCT;
    const r = await settle(f, state, c);
    assert.equal(r.body.result, 'settled', 'a refusal is not retried by Stripe for days');
    let s = await shares(db, c.fee.id);
    assert.deepEqual([s.salon.transferId, s.stylist.transferId], ['tr_zz_cof_1', null]);
    const { rows: [st] } = await db.query("SELECT send_error FROM fee_transfers WHERE fee_charge_id = $1::uuid AND kind = 'stylist'", [c.fee.id]);
    assert.match(st.send_error, /cannot receive/);
    assert.equal((await feeRow(db, c.fee.id)).error, 'payout_failed');

    const back = await refund(f, 'owner', c.fee.id, 5000);
    assert.equal(back.status, 200, JSON.stringify(back.body));
    assert.deepEqual(reversalCalls(state).map((x) => [x.path, x.params.amount]), [['/transfers/tr_zz_cof_1/reversals', 1936]],
      'only the share that went is reversed at Stripe');
    s = await shares(db, c.fee.id);
    assert.deepEqual([s.stylist.amount, s.stylist.reversed], [5808, 2904], 'the unsent share is owed for less');

    state.refuse = null;
    assert.equal((await money(f, 'manager', { fee: c.fee.id, action: 'resend' })).status, 403);
    const again = await money(f, 'owner', { fee: c.fee.id, action: 'resend' });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.fee.error, null);
    assert.deepEqual(again.body.notSent, []);
    const toStylist = posts(state, '/transfers').filter((t) => t.key.startsWith(`fee-${c.fee.id}-stylist`));
    assert.deepEqual(toStylist.map((t) => [t.key, t.params.amount, t.params.destination]), [
      [`fee-${c.fee.id}-stylist`, 5808, STYLIST_ACCT],
      [`fee-${c.fee.id}-stylist-r1`, 2904, STYLIST_ACCT],
    ], 'refused once, then sent at what is still owed under a fresh key (the old one with a new amount would be refused)');
    assert.equal(state.transfers.size, 2, 'one transfer made for the stylist');
    const { rows: [kept] } = await db.query(
      "SELECT send_key, resend_n, send_error FROM fee_transfers WHERE fee_charge_id = $1::uuid AND kind = 'stylist'", [c.fee.id]);
    assert.deepEqual([kept.send_key, kept.resend_n, kept.send_error], [`fee-${c.fee.id}-stylist-r1`, 1, null]);
    s = await shares(db, c.fee.id);
    assert.equal(s.stylist.transferId, 'tr_zz_cof_2');
    // 5808 + 3872 decided, 2904 + 1936 refunded: 2904 + 1936 paid out in all.
    assert.equal(s.stylist.amount - s.stylist.reversed + s.salon.amount - s.salon.reversed, 9680 - 4840);

    assert.equal((await money(f, 'owner', { fee: c.fee.id, action: 'resend' })).status, 200);
    assert.equal(posts(state, '/transfers').length, 3, 'nothing sent twice');
  });
});

test('Resend pays a share that was waiting for an account, once there is one', { skip }, async () => {
  await withFixtures({ salonAccount: null }, async (db, f, state) => {
    await arrange(db, f, commission);
    const c = await chargingFee(db, f);
    await settle(f, state, c);
    assert.equal((await feeRow(db, c.fee.id)).error, 'payout_pending');
    const early = await money(f, 'owner', { fee: c.fee.id, action: 'resend' });
    assert.equal(early.status, 200, JSON.stringify(early.body));
    assert.equal(early.body.fee.error, 'payout_pending', 'still nowhere to send it');
    assert.deepEqual(early.body.notSent.map((x) => x.share), ['salon']);
    assert.match(early.body.notSent[0].reason, /no Stripe account/);
    assert.equal(posts(state, '/transfers').length, 1);

    await db.query('UPDATE tenants SET stripe_account_id = $2::text WHERE id = $1::uuid', [f.t.id, SALON_ACCT]);
    const r = await money(f, 'owner', { fee: c.fee.id, action: 'resend' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.fee.error, null);
    const toSalon = posts(state, '/transfers').filter((t) => t.key.startsWith(`fee-${c.fee.id}-salon`));
    assert.deepEqual(toSalon.map((t) => [t.key, t.params.amount, t.params.destination]),
      [[`fee-${c.fee.id}-salon-r1`, 3872, SALON_ACCT]]);
    assert.equal((await shares(db, c.fee.id)).salon.destination, SALON_ACCT);
    const twice = await money(f, 'owner', { fee: c.fee.id, action: 'resend' });
    assert.equal(twice.status, 200);
    assert.deepEqual(twice.body.notSent, [], 'nothing left to send');
    assert.equal(posts(state, '/transfers').length, 2, 'sent once');
  });
});

test('a fully refunded fee owes no share: no waiting label, and Resend sends nothing even once there is an account', { skip }, async () => {
  // Boss, 2026-12-15, from the live $1 test: refunded in full, and the row
  // still offered Resend payout for a share that was waiting for an account.
  await withFixtures({ salonAccount: null }, async (db, f, state) => {
    await arrange(db, f, commission);
    const c = await chargingFee(db, f);
    await settle(f, state, c);
    assert.equal((await feeRow(db, c.fee.id)).error, 'payout_pending');
    const part = await refund(f, 'owner', c.fee.id, 4000, 0);
    assert.equal(part.status, 200, JSON.stringify(part.body));
    assert.equal((await feeRow(db, c.fee.id)).error, 'payout_pending', 'part refunded: the rest still waits');
    const full = await refund(f, 'owner', c.fee.id, 6000, 4000);
    assert.equal(full.status, 200, JSON.stringify(full.body));
    const row = await feeRow(db, c.fee.id);
    assert.deepEqual([row.status, row.refunded_cents, row.error], ['refunded', FEE, null]);

    // The salon connects Stripe later, and the old label is put back by hand
    // (the live row was refunded before this): still nothing goes.
    await db.query('UPDATE tenants SET stripe_account_id = $2::text WHERE id = $1::uuid', [f.t.id, SALON_ACCT]);
    await db.query("UPDATE fee_charges SET error = 'payout_pending' WHERE id = $1::uuid", [c.fee.id]);
    const before = posts(state, '/transfers').length;
    const r = await money(f, 'owner', { fee: c.fee.id, action: 'resend' });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.match(r.body.error, /refunded in full/);
    assert.equal(posts(state, '/transfers').length, before, 'nothing sent');
    assert.equal((await shares(db, c.fee.id)).salon.transferId, null);
  });
});

test('a Resend that keyed a share and stopped before sending is finished under its own key', { skip }, async () => {
  await withFixtures({ salonAccount: null }, async (db, f, state) => {
    await arrange(db, f, commission);
    const c = await chargingFee(db, f);
    await settle(f, state, c);
    // As a Resend leaves a share if it stops after keying it and before Stripe.
    await db.query('UPDATE tenants SET stripe_account_id = $2::text WHERE id = $1::uuid', [f.t.id, SALON_ACCT]);
    await db.query(
      `UPDATE fee_transfers SET destination = $2::text, resend_n = 1, send_key = $3::text
        WHERE fee_charge_id = $1::uuid AND kind = 'salon'`, [c.fee.id, SALON_ACCT, `fee-${c.fee.id}-salon-r1`]);
    const r = await money(f, 'owner', { fee: c.fee.id, action: 'resend' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const toSalon = posts(state, '/transfers').filter((t) => t.key.startsWith(`fee-${c.fee.id}-salon`));
    assert.deepEqual(toSalon.map((t) => t.key), [`fee-${c.fee.id}-salon-r1`], 'its own key, not a new one');
    assert.equal(r.body.fee.error, null);
  });
});

test('carry-forward off: a charge late in one period, settled in the next, withholds that period\'s rent once', { skip }, async () => {
  await withFixtures({ paySettings: { rentCarryForward: false } }, async (db, f, state) => {
    // Last week (P) and this week (P+1), both accrued; P was part paid at the desk.
    await arrange(db, f, renter(20000, 'week', day(-7)));
    await accrueRent(db, await stylistRow(db, f), new Date(), { timeZone: TZ });
    await db.query(
      `INSERT INTO holdback_ledger (tenant_id, stylist_id, owed_to, kind, period_start, amount_cents)
       VALUES ($1::uuid, $2::uuid, 'salon', 'payment', $3::date, -15000)`, [f.t.id, f.stylistId, day(-7)]);
    const c = await chargingFee(db, f);
    // Charged yesterday at noon (in P); its success is only processed now (in P+1).
    charged(state, c, { at: DateTime.fromISO(`${day(-1)}T12:00:00`, { zone: TZ }).toJSDate() });
    const r = await hook(succeeded(f, c));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const s = await shares(db, c.fee.id);
    assert.deepEqual([s.booth_rent.amount, s.stylist.amount], [5000, 4680], "P's 5000 still owed, then the stylist");
    assert.deepEqual((await ledger(db, f, "kind = 'holdback'")).map((x) => [x.amount_cents, x.p]), [[-5000, day(-7)]]);
    const st = await rentStatement(db, f.stylistId, new Date(), { carryForward: false, timeZone: TZ });
    assert.deepEqual(st.periods, [
      { periodStart: day(0), owedCents: 20000, withheldCents: 0 },
      { periodStart: day(-7), owedCents: 20000, withheldCents: 20000 },
    ], 'P withheld once, in full');
    assert.equal(st.dueCents, 20000, "P+1's rent untouched");
  });
});

// ── Disputes ─────────────────────────────────────────────────────────────

const disputeEvent = (type, c, status, extra = {}) => ({
  id: eventId(), type,
  data: { object: { id: `dp_zz_cof_settle_${c.fee.id.slice(0, 8)}`, object: 'dispute', charge: c.charge, payment_intent: c.pi, amount: FEE, status, ...extra } },
});

test('a lost dispute reverses both transfers in full, restores the rent and charges the dispute fee as the salon set', { skip }, async () => {
  await withFixtures({ paySettings: { disputeFeePayer: 'stylist' } }, async (db, f, state) => {
    await arrange(db, f, renter(5000));
    const c = await chargingFee(db, f);
    await settle(f, state, c);

    const opened = await hook(disputeEvent('charge.dispute.created', c, 'needs_response'));
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    assert.equal((await feeRow(db, c.fee.id)).status, 'disputed');
    assert.equal((await hook(disputeEvent('charge.dispute.created', c, 'needs_response'))).status, 200);
    assert.equal(reversalCalls(state).length, 0);

    const lostEvent = () => disputeEvent('charge.dispute.closed', c, 'lost', {
      balance_transactions: [{ id: 'txn_zz_dispute', amount: -FEE, fee: 1500 }],
    });
    const lost = await hook(lostEvent());
    assert.equal(lost.status, 200, JSON.stringify(lost.body));
    assert.deepEqual(reversalCalls(state).map((x) => [x.path, x.params.amount, x.key]), [
      ['/transfers/tr_zz_cof_1/reversals', 5000, `fee-${c.fee.id}-dispute-booth_rent`],
      ['/transfers/tr_zz_cof_2/reversals', 4680, `fee-${c.fee.id}-dispute-stylist`],
    ]);
    const row = await feeRow(db, c.fee.id);
    assert.equal(row.status, 'dispute_lost');
    assert.equal(row.dispute_fee_cents, 1500, 'from the dispute\'s balance transaction');
    assert.equal(row.dispute_fee_payer, 'stylist');
    assert.deepEqual((await ledger(db, f, "kind IN ('restore', 'dispute_fee')")).map((x) => [x.owed_to, x.kind, x.amount_cents]), [
      ['platform', 'dispute_fee', 1500],
      ['salon', 'restore', 5000],
    ]);
    assert.deepEqual(await due(db, f), { rentCents: 5000, platformCents: 1500 });

    assert.equal((await hook(lostEvent())).status, 200);
    assert.equal(reversalCalls(state).length, 2, 'once, however often it is sent');
    assert.equal((await ledger(db, f, "kind = 'dispute_fee'")).length, 1);
    assert.equal((await refund(f, 'owner', c.fee.id, 100)).status, 409);
  });
});

test('a dispute opened before the success arrives holds every payout; won, they go', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    await arrange(db, f, commission);
    const c = await chargingFee(db, f);
    assert.equal((await hook(disputeEvent('charge.dispute.created', c, 'needs_response'))).status, 200);
    assert.equal((await feeRow(db, c.fee.id)).status, 'disputed');

    await settle(f, state, c);
    assert.equal(posts(state, '/transfers').length, 0, 'no transfer after a dispute');
    const s = await shares(db, c.fee.id);
    assert.deepEqual([s.stylist.amount, s.salon.amount, s.stylist.transferId], [5808, 3872, null], 'decided, held');
    assert.equal((await feeRow(db, c.fee.id)).status, 'disputed');

    const won = await hook(disputeEvent('charge.dispute.closed', c, 'won'));
    assert.equal(won.status, 200, JSON.stringify(won.body));
    assert.equal((await feeRow(db, c.fee.id)).status, 'succeeded');
    assert.deepEqual(posts(state, '/transfers').map((t) => t.params.amount).sort(), [3872, 5808]);
    assert.equal((await hook(disputeEvent('charge.dispute.closed', c, 'won'))).status, 200);
    assert.equal(posts(state, '/transfers').length, 2);
  });
});

// ── The review every refund goes through first (refund-requests.js) ───────

const askRefund = (f, who, fee, amountCents, o = {}) =>
  money(f, who, { fee, action: 'refund', amountCents, expectedRefundedCents: 0, reason: 'ZZ she called ahead', ...o });
const feesAs = async (f, who, which = 'pending') =>
  (await callRoute(moneyRoute, `/api/staff/money?fees=${which}`, undefined, 'GET', f.cookie[who])).body;

test('a fee\'s refund is asked for and approved: nothing moves before, once after', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    await arrange(db, f, commission);
    const c = await chargingFee(db, f);
    assert.equal((await askRefund(f, 'owner', c.fee.id, 3000)).body.code, 'FEE_STATE', 'not paid yet');
    await settle(f, state, c);

    // The stylist whose client it is may ask; somebody with no chair does not see the fee.
    assert.equal((await askRefund(f, 'manager', c.fee.id, 3000)).status, 404);
    assert.equal((await askRefund(f, 'stylist', c.fee.id, 3000, { reason: '' })).body.code, 'NO_REASON');
    const r = await askRefund(f, 'stylist', c.fee.id, 3000);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual([r.body.refund.kind, r.body.refund.feeId, r.body.refund.status], ['fee', c.fee.id, 'pending']);
    assert.equal((await askRefund(f, 'owner', c.fee.id, 3000)).body.code, 'REFUND_WAITING');
    assert.equal(posts(state, '/refunds').length, 0);
    assert.equal((await feeRow(db, c.fee.id)).refunded_cents, 0);

    const waiting = (await feesAs(f, 'owner')).refunds;
    assert.deepEqual(waiting.map((x) => [x.id, x.feeKind, x.amountCents, x.totalCents, x.stale]), [[r.body.refund.id, 'no_show', 3000, FEE, false]]);
    assert.equal((await money(f, 'stylist', { refund: r.body.refund.id, action: 'approve' })).status, 403);
    const two = await Promise.all([1, 2].map(() => money(f, 'owner', { refund: r.body.refund.id, action: 'approve' })));
    assert.ok(two.some((x) => x.status === 200), JSON.stringify(two.map((x) => x.body)));
    assert.equal(state.refunds.size, 1);
    assert.equal((await feeRow(db, c.fee.id)).refunded_cents, 3000);
    assert.equal((await feesAs(f, 'stylist', 'recent')).refunds[0].status, 'approved');
  });
});

test('a fee\'s refund declined leaves the fee and its payouts alone', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    await arrange(db, f, commission);
    const c = await chargingFee(db, f);
    await settle(f, state, c);
    const id = (await askRefund(f, 'stylist', c.fee.id, FEE)).body.refund.id;
    const paid = await shares(db, c.fee.id);
    assert.equal((await money(f, 'owner', { refund: id, action: 'decline' })).body.refund.status, 'declined');
    assert.deepEqual(await shares(db, c.fee.id), paid);
    assert.equal((await feeRow(db, c.fee.id)).status, 'succeeded');
    assert.equal(posts(state, '/refunds').length, 0);
  });
});

test('approved with the payouts not taken back yet: the refund stands approved, and the owner is told', { skip }, async () => {
  await withFixtures({}, async (db, f, state) => {
    await arrange(db, f, commission);
    const c = await chargingFee(db, f);
    await settle(f, state, c);
    const id = (await askRefund(f, 'stylist', c.fee.id, 5000)).body.refund.id;
    state.transferReadDown = true;
    const r = await money(f, 'owner', { refund: id, action: 'approve' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.refund.status, 'approved');
    assert.match(r.body.notice, /^The refund went through\./);
    assert.equal(state.refunds.size, 1);
  });
});
