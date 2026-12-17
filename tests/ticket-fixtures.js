/**
 * What the ticket payment tests share: a ZZ salon of its own (so nothing
 * here reads or changes another file's), a signed-in call into the staff
 * router, and a stand-in for Stripe that behaves like it: keyed requests
 * answered once, a card that refuses, an answer lost on the way back, and
 * the balance transaction arriving late. Not a test file itself.
 */
import { createHmac } from 'node:crypto';
import { Readable } from 'node:stream';

import { DateTime } from 'luxon';

import { createSession } from '../api/_lib/auth.js';
import { pool } from '../api/_lib/db.js';
import { ensureSchema } from '../api/_lib/ensure-schema.js';
import { StripeError, setStripeTransport } from '../api/_lib/stripe.js';
import { refundVisit } from '../api/_lib/visit-pay.js';
import router from '../api/staff/[action].js';

export const TZ = 'America/New_York';
export const SECRET = 'whsec_test_zz';
export const PM = 'pm_zz_tp';
export const CUS = 'cus_zz_tp';
const QUIET = ['RESEND_API_KEY', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET',
  'TOKEN_KEY', 'STRIPE_WEBHOOK_SECRET', 'STRIPE_SECRET_KEY', 'ANTHROPIC_API_KEY', 'TICKET_CHECKOUT', 'PAYOUTS_FROM', 'SAVED_CARD_CHECKOUT'];

/** A client's signature at checkout: the smallest PNG there is. */
export const SIGNED = {
  signature: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
};

/** The client's signature for one total, in cents: a signature is for the amount they saw. */
export const signed = (cents) => ({ ...SIGNED, cents });

/** No provider is reachable, and ticket checkout (and a saved card at it) is on unless told otherwise. Returns the undo. */
export function quietEnv({ checkout = 'on', savedCard = 'on' } = {}) {
  const saved = Object.fromEntries(QUIET.map((k) => [k, process.env[k]]));
  for (const k of QUIET) delete process.env[k];
  process.env.STRIPE_WEBHOOK_SECRET = SECRET;
  // Go-live long ago, so every card ticket a test pays is payable; the
  // payable tests move it themselves.
  process.env.PAYOUTS_FROM = '2020-01-01T00:00:00Z';
  if (checkout) process.env.TICKET_CHECKOUT = checkout;
  if (savedCard) process.env.SAVED_CARD_CHECKOUT = savedCard;
  return () => {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  };
}

/** Every email the app sends, kept instead of sent. */
export function mailbox() {
  const mails = [];
  const before = globalThis.__synergyResend;
  process.env.RESEND_API_KEY = 're_test_zz';
  const box = { mails, refuse: null, restore() { globalThis.__synergyResend = before; } };
  globalThis.__synergyResend = {
    emails: { send: async (m) => (box.refuse ? { data: null, error: { message: box.refuse } } : (mails.push(m), { data: { id: `zz-${mails.length}` }, error: null })) },
  };
  return box;
}

function respond(resolve) {
  return {
    statusCode: 200, headers: {},
    status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; return this; },
    end(text) { resolve({ status: this.statusCode, body: text ? JSON.parse(text) : null }); },
  };
}

/** One signed-in request through the staff router, as the console sends it. */
export function call(cookie, method, path, body) {
  const [name, qs] = path.split('?');
  return new Promise((resolve) => {
    router({
      method, url: `/api/staff/${name}${qs ? `?${qs}` : ''}`, query: { action: name },
      headers: { cookie, host: 'localhost', origin: 'http://localhost' }, body,
    }, respond(resolve));
  });
}

/**
 * The refund itself, as an approved request makes it (refund-requests.js),
 * answered in the shape a request gets. No endpoint makes one without that
 * review; what the review does is tests/refund-review.integration.test.js's.
 */
export async function refundNow(f, who, ref, body) {
  try {
    return { status: 200, body: await refundVisit(f.t, f.users[who], ref, body) };
  } catch (err) {
    if (!err.status) throw err;
    return { status: err.status, body: { error: err.message, code: err.code } };
  }
}

/** A signed event through the webhook, its body a raw stream as Vercel hands it over. */
let evt = 0;
export const eventId = () => `evt_zz_tp_${Date.now()}_${evt += 1}`;
export function hook(type, object, id = eventId()) {
  const bytes = Buffer.from(JSON.stringify({ id, type, data: { object } }));
  const t = Math.floor(Date.now() / 1000);
  const req = Readable.from([bytes]);
  req.method = 'POST';
  req.url = '/api/staff/stripe-hook';
  req.query = { action: 'stripe-hook' };
  req.headers = { host: 'localhost', 'stripe-signature': `t=${t},v1=${createHmac('sha256', SECRET).update(`${t}.`).update(bytes).digest('hex')}` };
  return new Promise((resolve) => { router(req, respond(resolve)); });
}

async function sessionFor(user) {
  const res = { headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; } };
  await createSession(res, user);
  return String(res.headers['set-cookie']).split(';')[0];
}

export const day = (n) => DateTime.now().setZone(TZ).startOf('day').plus({ days: n }).toISODate();

export async function cleanup(key) {
  const db = pool();
  const mine = `SELECT id FROM tenants WHERE slug LIKE 'zz-tp-${key}%'`;
  await db.query("DELETE FROM stripe_events WHERE id LIKE 'evt_zz_tp_%'");
  for (const t of ['balance_entries', 'holdback_ledger', 'pay_links', 'visit_payments', 'message_sends', 'cashout_requests', 'fee_charges', 'appointments']) {
    await db.query(`DELETE FROM ${t} WHERE tenant_id IN (${mine})`).catch((err) => { if (err.code !== '42P01') throw err; });
  }
  await db.query(`DELETE FROM tenants WHERE slug LIKE 'zz-tp-${key}%'`);
}

/**
 * The salon: an owner, a manager, a front desk person (no chair), and two
 * stylists with chairs: `nina` on 50% commission, `rosa` with no pay set
 * (arrange() gives her some). One client with a card saved on their record.
 */
export async function setup(key, { paySettings = {} } = {}) {
  await ensureSchema();
  await cleanup(key);
  const db = pool();
  const slug = `zz-tp-${key}`;
  const { rows: [t] } = await db.query(
    `INSERT INTO tenants (slug, name, timezone, pay_settings, reply_to)
     VALUES ($1::text, 'ZZ TP Salon', $2::text, $3::jsonb, $4::text) RETURNING *`,
    [slug, TZ, JSON.stringify(paySettings), `${slug}-inbox@example.com`]);
  const f = { db, key, t, tenant: t, users: {}, cookie: {}, chairs: {} };
  for (const [name, role] of [['owner', 'owner'], ['manager', 'manager'], ['desk', 'front_desk'], ['nina', 'stylist'], ['rosa', 'stylist']]) {
    const { rows: [u] } = await db.query(
      `INSERT INTO staff_users (tenant_id, email, password_hash, name, role, onboarded_at, stripe_account_id)
       VALUES ($1::uuid, $2::text, 'x', $3::text, $4::staff_role, now(), $5::text) RETURNING *`,
      [t.id, `${slug}-${name}@example.com`, `ZZ TP ${name}`, role, role === 'owner' ? null : `acct_zz_tp_${name}`]);
    f.users[name] = u;
    f.cookie[name] = await sessionFor(u);
  }
  for (const name of ['nina', 'rosa']) {
    const { rows: [s] } = await db.query(
      `INSERT INTO stylists (tenant_id, slug, name, staff_user_id, active, service_details)
       VALUES ($1::uuid, $2::text, $3::text, $4::uuid, true, '{"lunch": false}'::jsonb) RETURNING id, slug`,
      [t.id, `${slug}-${name}`, `ZZ TP ${name}`, f.users[name].id]);
    f.chairs[name] = s;
  }
  f.svc = {};
  for (const s of ['cut', 'color']) {
    f.svc[s] = (await db.query(
      `INSERT INTO services (tenant_id, slug, name, category, duration_min)
       VALUES ($1::uuid, $2::text, $3::text, $4::text, 30) RETURNING id, slug, name`,
      [t.id, `zz-tp-${s}`, `ZZ ${s}`, s === 'cut' ? 'cuts' : 'color'])).rows[0];
  }
  f.contact = (await db.query(
    `INSERT INTO contacts (tenant_id, name, email, phone, source, status, stripe_customer_id,
                           card_pm_id, card_brand, card_last4, card_exp_month, card_exp_year, card_on_file)
     VALUES ($1::uuid, 'ZZ TP Client', $2::text, '8135550177', 'test', 'booked', $3::text, $4::text, 'visa', '4242', 12, 2099, true)
     RETURNING *`,
    [t.id, `${slug}-client@example.com`, CUS, PM])).rows[0];
  await arrange(f, 'nina', { payType: 'commission', stylistPct: 50 });
  return f;
}

export const renter = (rentCents, rentStartsOn = day(-2)) => ({ payType: 'booth_renter', rentCents, rentPeriod: 'week', rentStartsOn });

export const arrange = (f, name, a) => f.db.query(
  `UPDATE stylists SET pay_type = $2::text, stylist_pct = $3::numeric, rent_cents = $4::int, rent_period = $5::text,
          rent_starts_on = $6::date, rent_accrues_from = $6::date WHERE id = $1::uuid`,
  [f.chairs[name].id, a?.payType ?? null, a?.stylistPct ?? null, a?.rentCents ?? null, a?.rentPeriod ?? null, a?.rentStartsOn ?? null]);

let seq = 0;
/** A visit earlier today (or `at`), itemized, priced at `cents` (an array is one price a service; null is unpriced). */
export async function visit(f, name = 'nina', cents = 10000, { at = null, status = 'booked', contact = f.contact, card = false } = {}) {
  seq += 1;
  const ref = `ZZTP${String(Date.now()).slice(-5)}${seq}`.toUpperCase().slice(0, 14);
  const prices = Array.isArray(cents) ? cents : [cents];
  const svcs = [f.svc.cut, f.svc.color];
  const lines = prices.map((c, i) => ({ slug: svcs[i % 2].slug, name: svcs[i % 2].name, durationMin: 5, priceCents: c }));
  const total = prices.some((c) => c == null) ? null : prices.reduce((x, y) => x + y, 0);
  // Never two at once for one chair, and always on today's date.
  const start = at || DateTime.now().setZone(TZ).startOf('day').plus({ minutes: seq * 5 }).toISO();
  const { rows: [a] } = await f.db.query(
    `INSERT INTO appointments (tenant_id, ref, stylist_id, service_id, contact_id, starts_at, duration_min, buffer_min, during,
                               guest_name, guest_email, guest_phone, manage_token, status, services, price_cents,
                               card_pm_id, card_brand, card_last4, card_customer_id, card_saved_at)
     VALUES ($1::uuid, $2::text, $3::uuid, $4::uuid, $5::uuid, $6::timestamptz, 5, 0,
             tstzrange($6::timestamptz, $6::timestamptz + interval '5 minutes', '[)'),
             'ZZ TP Client', $7::text, '8135550177', $8::text, $9::appointment_status, $10::jsonb, $11::int,
             $12::text, $13::text, $14::text, $15::text, CASE WHEN $12::text IS NULL THEN NULL ELSE now() END)
     RETURNING *`,
    [f.t.id, ref, f.chairs[name].id, f.svc.cut.id, contact?.id ?? null, start, contact?.email ?? null, `tok-${ref}`, status,
      JSON.stringify(lines), total, card ? 'pm_zz_tp_visit' : null, card ? 'mastercard' : null, card ? '5454' : null, card ? 'cus_zz_tp_visit' : null]);
  return a;
}

/** A payment as it stands, the balance written for it, and the rent withheld from it. */
export async function written(f, paymentId) {
  const { rows: [p] } = await f.db.query('SELECT * FROM visit_payments WHERE id = $1::uuid', [paymentId]);
  const { rows } = await f.db.query(
    'SELECT kind, amount_cents FROM balance_entries WHERE visit_payment_id = $1::uuid ORDER BY created_at, id', [paymentId]);
  const { rows: [l] } = await f.db.query(
    'SELECT COALESCE(-sum(amount_cents), 0)::int AS held FROM holdback_ledger WHERE visit_payment_id = $1::uuid', [paymentId]);
  return { p, entries: rows.map((r) => [r.kind, r.amount_cents]), balance: rows.reduce((n, r) => n + r.amount_cents, 0), rentHeld: l.held };
}

/**
 * The stand-in Stripe. state.refuse is the next charge's refusal;
 * state.loseAnswer(call) makes something and drops the reply; state.dropBefore
 * drops the request before Stripe hears it; state.feeLate keeps the balance
 * transaction off charges until feeArrives(). 3.15% + nothing would be a
 * guess, so a charge's fee is state.feeCents, 378 unless set.
 */
export function stripe(state = {}) {
  Object.assign(state, {
    calls: [], intents: new Map(), charges: new Map(), keyed: new Map(), refunds: [], disputes: {}, sessions: {}, customers: 0,
    feeCents: state.feeCents ?? 378, n: 0,
  });
  const tag = Math.random().toString(36).slice(2, 8);
  const drop = () => { throw new TypeError('fetch failed'); };
  const missing = (what) => { throw new StripeError(`No such ${what}`, { status: 404, code: 'resource_missing' }); };
  // The client passed their bank's check: the waiting PaymentIntent is paid.
  state.finish3ds = (id) => {
    const it = state.intents.get(id);
    const ch = {
      id: `ch_zz_tp_3ds_${id}`, object: 'charge', status: 'succeeded', amount: it.amount, amount_refunded: 0, currency: 'usd',
      payment_intent: id, created: Math.floor(Date.now() / 1000), balance_transaction: { id: 'txn', fee: state.feeCents },
    };
    state.charges.set(ch.id, ch);
    Object.assign(it, { status: 'succeeded', latest_charge: ch.id, next_action: null });
  };
  state.feeArrives = () => { state.feeLate = false; for (const c of state.charges.values()) c.balance_transaction = { id: 'txn', fee: state.feeCents }; };
  setStripeTransport(async (method, path, params, headers) => {
    const key = headers['Idempotency-Key'] || null;
    const c = { method, path, params, key };
    state.calls.push(c);
    if (state.down) drop();
    if (state.dropBefore?.(c)) { state.dropBefore = null; drop(); }
    const lose = () => { if (state.loseAnswer?.(c)) { state.loseAnswer = null; drop(); } };
    if (method === 'POST' && path === '/payment_intents') {
      const seen = state.keyed.get(key);
      if (seen) { if (seen.err) throw seen.err; return seen.pi; }
      state.n += 1;
      const id = `pi_zz_tp_${tag}_${state.n}`;
      if (state.refuse) {
        const err = new StripeError(state.refuse.message || 'Your card was declined.', { status: 402, type: 'card_error', code: state.refuse.code || 'card_declined', paymentIntentId: id });
        state.intents.set(id, { id, object: 'payment_intent', status: 'requires_payment_method', amount: params.amount, currency: 'usd', metadata: params.metadata, customer: params.customer, latest_charge: null, last_payment_error: { message: err.message, code: err.code } });
        state.keyed.set(key, { err });
        state.refuse = null;
        throw err;
      }
      // The bank wants the cardholder to confirm (3-D Secure). Asked to fail
      // rather than wait (the desk's own charge), Stripe refuses outright.
      if (state.ask3ds) {
        if (params.error_on_requires_action === true) {
          const err = new StripeError('Your card was declined. This transaction requires authentication.',
            { status: 402, type: 'card_error', code: 'authentication_required', paymentIntentId: id });
          state.intents.set(id, { id, object: 'payment_intent', status: 'requires_payment_method', amount: params.amount, currency: 'usd', metadata: params.metadata, customer: params.customer, latest_charge: null, last_payment_error: { message: err.message, code: err.code } });
          state.keyed.set(key, { err });
          throw err;
        }
        const waiting = { id, object: 'payment_intent', status: 'requires_action', amount: params.amount, currency: 'usd', metadata: params.metadata,
          customer: params.customer, latest_charge: null, client_secret: `${id}_secret_zz`, next_action: { type: 'use_stripe_sdk' } };
        state.intents.set(id, waiting);
        state.keyed.set(key, { pi: waiting });
        return waiting;
      }
      const ch = {
        id: `ch_zz_tp_${tag}_${state.n}`, object: 'charge', status: 'succeeded', amount: params.amount, amount_refunded: 0, currency: 'usd',
        payment_intent: id, created: Math.floor(Date.now() / 1000), balance_transaction: state.feeLate ? null : { id: 'txn', fee: state.feeCents },
      };
      const pi = { id, object: 'payment_intent', status: 'succeeded', amount: params.amount, currency: 'usd', metadata: params.metadata, customer: params.customer, latest_charge: ch.id };
      state.charges.set(ch.id, ch);
      state.intents.set(id, pi);
      state.keyed.set(key, { pi });
      lose();
      return pi;
    }
    if (method === 'GET' && path === '/payment_intents') {
      return { object: 'list', has_more: false, data: [...state.intents.values()].filter((p) => p.customer === params.customer) };
    }
    const pi = path.match(/^\/payment_intents\/([^/]+)(\/cancel)?$/);
    if (pi) {
      const it = state.intents.get(decodeURIComponent(pi[1])) || missing('payment_intent');
      if (pi[2]) it.status = 'canceled';
      return it;
    }
    if (method === 'GET' && path.startsWith('/charges/')) return state.charges.get(decodeURIComponent(path.slice(9))) || missing('charge');
    if (method === 'GET' && path.startsWith('/disputes/')) return state.disputes[decodeURIComponent(path.slice(10))] || missing('dispute');
    if (method === 'POST' && path === '/refunds') {
      const seen = state.keyed.get(key);
      if (seen) return seen.refund;
      if (state.refuseRefund) { const m = state.refuseRefund; state.refuseRefund = null; throw new StripeError(m, { status: 400 }); }
      const ch = state.charges.get(params.charge) || missing('charge');
      ch.amount_refunded += params.amount;
      const refund = { id: `re_zz_tp_${state.refunds.length + 1}`, amount: params.amount, charge: ch.id };
      state.refunds.push(refund);
      state.keyed.set(key, { refund });
      lose();
      return refund;
    }
    if (method === 'POST' && path === '/customers') { state.customers += 1; return { id: `cus_zz_tp_${tag}_${state.customers}` }; }
    if (method === 'POST' && path === '/checkout/sessions') {
      state.n += 1;
      const id = `cs_zz_tp_${tag}_${state.n}`;
      state.sessions[id] = { id, mode: 'setup', url: `https://checkout.stripe.test/${id}`, customer: params.customer, metadata: params.metadata, setup_intent: null, params };
      return state.sessions[id];
    }
    if (method === 'GET' && path.startsWith('/checkout/sessions/')) return state.sessions[decodeURIComponent(path.slice(19))] || missing('session');
    if (state.other) return state.other(c);
    throw new Error(`unexpected Stripe call ${method} ${path}`);
  });
  return state;
}
export const noStripe = () => setStripeTransport(null);
