/**
 * A manager reviews a flagged fee, approves or waives it, and the approved
 * fee is charged off-session to the card on its own appointment, with Try
 * again after a failure (card on file, Task 10).
 *
 *   - Owners and admins review every fee; a manager only fees on their own
 *     chair (another chair's fee is 404, and absent from their list); a
 *     manager with no chair sees none. A stylist reads their own chair's
 *     fees and can act on none (403).
 *   - An approve makes exactly one Stripe call, even two at once: off
 *     session, the fee row's amount (never today's setting), the
 *     appointment's own card and the contact's customer, transfer group
 *     booking_<appointment id>, idempotency key fee-<id>-a<attempt>.
 *   - A decline sets failed with Stripe's message and sends one alert, with
 *     no card details, even when the webhook reports the same failure too.
 *   - Try again uses a new key. A waive never calls Stripe. A visit
 *     reopened since, or one with no card of its own, is refused.
 *   - An error that does not prove the charge failed leaves it charging.
 *
 * Driven through the real handlers (money, and the webhook through the staff
 * router) with a stand-in Stripe and a stand-in Resend; no key that could
 * reach a provider is left set. ZZ stylists zz-cof-r1/zz-cof-r2 and ZZCOF
 * refs, removed before and after; the salon's policy and reply-to are put back.
 */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { Readable } from 'node:stream';
import test from 'node:test';

import { takeTurnsWithCardFixtures } from './card-fixtures-lock.js';

import { createSession } from '../api/_lib/auth.js';
import { pool } from '../api/_lib/db.js';
import { alertFeeFailed } from '../api/_lib/fees.js';
import { ensureSchema } from '../api/_lib/ensure-schema.js';
import { StripeError, setStripeTransport } from '../api/_lib/stripe.js';
import router from '../api/staff/[action].js';
import moneyRoute from '../api/staff/_routes/money.js';

const skip = process.env.DATABASE_URL ? false : 'DATABASE_URL is not set';
takeTurnsWithCardFixtures();

const R1 = 'zz-cof-r1';
const R2 = 'zz-cof-r2';
// What the guests agreed to (example values, tests only), and a different
// figure the salon has set since, which no charge may use.
const AGREED = { on: true, feeCents: 2500, windowHours: 24, graceMin: 20, stylists: [R1, R2], version: 1 };
const TODAY = { ...AGREED, feeCents: 9900, version: 2 };
const PM = 'pm_zz_cof_review';
const NEWER_PM = 'pm_zz_cof_review_newer';
const CUS = 'cus_zz_cof_review';
const INBOX = 'zz-cof-r-inbox@example.com';
const SECRET = 'whsec_test_zz';
const SENDERS = ['RESEND_API_KEY', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET', 'TOKEN_KEY', 'STRIPE_WEBHOOK_SECRET', 'STRIPE_SECRET_KEY', 'ANTHROPIC_API_KEY'];

/** Clears every key that could reach a real provider, and puts them back. */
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

function money(method, url, body, cookie) {
  return new Promise((resolve) => {
    moneyRoute({ method, url, headers: { cookie, host: 'localhost', origin: 'http://localhost' }, body }, respond(resolve));
  });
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
  return new Promise((resolve) => { router(req, respond(resolve)); });
}

async function cleanup(db) {
  const zzStylists = "SELECT id FROM stylists WHERE slug LIKE 'zz-cof-r%'";
  const zzAppts = `SELECT id FROM appointments WHERE ref LIKE 'ZZCOFR%' OR stylist_id IN (${zzStylists})`;
  const zzUsers = "SELECT id FROM staff_users WHERE email LIKE 'zz-cof-r%'";
  await db.query("DELETE FROM stripe_events WHERE id LIKE 'evt_zz_cof_r%'");
  // Fees first: they hold their appointment (ON DELETE RESTRICT).
  await db.query(`DELETE FROM fee_charges WHERE appointment_id IN (${zzAppts})`);
  await db.query(`DELETE FROM appointments WHERE id IN (${zzAppts})`);
  await db.query("DELETE FROM contacts WHERE email LIKE 'zz-cof-r%'");
  await db.query(`DELETE FROM stylists WHERE id IN (${zzStylists})`);
  await db.query(`DELETE FROM staff_sessions WHERE user_id IN (${zzUsers})`);
  await db.query("DELETE FROM staff_users WHERE email LIKE 'zz-cof-r%'");
}

async function sessionFor(user) {
  const res = { headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; } };
  await createSession(res, user);
  return String(res.headers['set-cookie']).split(';')[0];
}

async function setup(db) {
  await ensureSchema();
  const { rows: [t] } = await db.query(
    `SELECT id, timezone, to_jsonb(tenants) -> 'noshow_policy' AS noshow_policy,
            to_jsonb(tenants) ->> 'reply_to' AS reply_to FROM tenants WHERE slug = 'synergy'`,
  );
  const person = async (key, role) => (await db.query(
    `INSERT INTO staff_users (tenant_id, email, password_hash, name, role, onboarded_at)
     VALUES ($1, $2, 'x', $3, $4, now()) RETURNING *`,
    [t.id, `zz-cof-r-${key}@example.com`, `ZZ Cof R ${key}`, role])).rows[0];
  const owner = await person('owner', 'owner');
  const manager = await person('manager', 'manager');
  const lone = await person('lone', 'manager');
  const stylist = await person('stylist', 'stylist');
  // The manager's own chair is R1; the stylist's is R2.
  const chair = async (slug, userId) => (await db.query(
    `INSERT INTO stylists (tenant_id, slug, name, staff_user_id, active, service_details, noshow_fee_cents)
     VALUES ($1, $2, $3, $4, true, '{"lunch": false}'::jsonb, 2500) RETURNING id`,
    [t.id, slug, `ZZ Cof ${slug.slice(-2).toUpperCase()}`, userId])).rows[0].id;
  const r1 = await chair(R1, manager.id);
  const r2 = await chair(R2, stylist.id);
  const { rows: [svc] } = await db.query("SELECT id FROM services WHERE tenant_id = $1 AND slug = 'womens-cut'", [t.id]);
  // The client has saved a newer card since; a fee still goes on the visit's own.
  const { rows: [c] } = await db.query(
    `INSERT INTO contacts (tenant_id, name, email, phone, source, status, stripe_customer_id, card_pm_id, card_brand, card_last4)
     VALUES ($1, 'ZZ Cof R Client', 'zz-cof-r-client@example.com', '8135550191', 'test', 'booked', $2, $3, 'mastercard', '5555')
     RETURNING id`, [t.id, CUS, NEWER_PM]);
  await db.query('UPDATE tenants SET noshow_policy = $2::jsonb, reply_to = $3::text WHERE id = $1::uuid',
    [t.id, JSON.stringify(TODAY), INBOX]);
  return {
    t, owner, manager, lone, stylist, r1, r2, svc, contactId: c.id,
    cookie: {
      owner: await sessionFor(owner), manager: await sessionFor(manager),
      lone: await sessionFor(lone), stylist: await sessionFor(stylist),
    },
  };
}

let seq = 0;
/** A visit in the past on `stylistId`, already `status`, with the guest's card and agreement, and its fee up for review. */
async function feeOn(db, f, stylistId, { kind = 'no_show', status = kind === 'no_show' ? 'no_show' : 'cancelled', card = true, feeStatus = 'pending_review' } = {}) {
  seq += 1;
  const ref = `ZZCOFR${String(Date.now()).slice(-4)}${seq}`.slice(0, 12);
  const start = new Date(Date.now() - (seq + 1) * 3600000).toISOString();
  const { rows: [a] } = await db.query(
    `INSERT INTO appointments (tenant_id, ref, stylist_id, service_id, contact_id, starts_at, duration_min,
                               buffer_min, during, guest_name, guest_email, guest_phone, manage_token, status,
                               card_pm_id, card_brand, card_last4, card_saved_at, consent_at, policy, card_customer_id)
     VALUES ($1::uuid, $2::text, $3::uuid, $4::uuid, $5::uuid, $6::timestamptz, 10, 0,
             tstzrange($6::timestamptz, $6::timestamptz + interval '10 minutes', '[)'),
             'ZZ Cof R Client', 'zz-cof-r-client@example.com', '8135550191', $7::text, $8::appointment_status,
             $9::text, $10::text, $11::text, now(), now(), $12::jsonb, $13::text)
     RETURNING *`,
    [f.t.id, ref, stylistId, f.svc.id, f.contactId, start, `tok-${ref}`, status,
      card ? PM : null, card ? 'visa' : null, card ? '4242' : null, JSON.stringify({ ...AGREED, consent: 'zz consent' }),
      card ? CUS : null],
  );
  const { rows: [fee] } = await db.query(
    `INSERT INTO fee_charges (tenant_id, appointment_id, stylist_id, kind, amount_cents, status, flagged_by, flagged_via)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::int, $6::text, $7::uuid, 'staff') RETURNING *`,
    [f.t.id, a.id, stylistId, kind, AGREED.feeCents, feeStatus, f.owner.id],
  );
  return { appt: a, fee };
}

const feeRow = async (db, id) => (await db.query('SELECT * FROM fee_charges WHERE id = $1::uuid', [id])).rows[0];

/**
 * A stand-in Stripe that answers PaymentIntent creation with `answer(call)`,
 * where call = { params, headers, n } and n counts creations only; a slow
 * answer lets two requests race. Try again and a waive look up the earlier
 * attempt's PaymentIntent and cancel it if it still waits on the guest
 * (fee-settle tests that); here it is always one the card refused.
 */
function stripe(state, answer) {
  setStripeTransport(async (method, path, params, headers) => {
    const n = state.calls.filter((c) => c.method === 'POST' && c.path === '/payment_intents').length + 1;
    const call = { method, path, params, headers, n };
    state.calls.push(call);
    if (method === 'POST' && path === '/payment_intents') return answer(call);
    const old = path.match(/^\/payment_intents\/([^/]+)(\/cancel)?$/);
    if (old) return { id: old[1], object: 'payment_intent', status: old[2] ? 'canceled' : 'requires_payment_method' };
    throw new Error(`unexpected Stripe call ${method} ${path}`);
  });
}
const piCalls = (state) => state.calls.filter((c) => c.path === '/payment_intents');
const succeeded = ({ n }) => ({ id: `pi_zz_cof_r_${n}`, object: 'payment_intent', status: 'succeeded' });
const declined = ({ n }) => {
  throw new StripeError('Your card was declined.', {
    status: 402, code: 'card_declined', type: 'card_error', paymentIntentId: `pi_zz_cof_r_${n}`,
  });
};

async function withFixtures(body) {
  const db = pool();
  await cleanup(db);
  const restoreEnv = quietEnv();
  const box = mailbox();
  const state = { calls: [] };
  const f = await setup(db);
  try {
    await body(db, f, state, box);
  } finally {
    setStripeTransport(null);
    box.restore();
    restoreEnv();
    await db.query('UPDATE tenants SET noshow_policy = $2::jsonb, reply_to = $3::text WHERE id = $1::uuid',
      [f.t.id, f.t.noshow_policy ? JSON.stringify(f.t.noshow_policy) : null, f.t.reply_to]);
    await cleanup(db);
  }
}

const patch = (f, who, fee, action) => money('PATCH', '/api/staff/money', { fee, action }, f.cookie[who]);
const list = (f, who, which = 'pending') => money('GET', `/api/staff/money?fees=${which}`, null, f.cookie[who]);
const one = (f, who, id) => money('GET', `/api/staff/money?fee=${id}`, null, f.cookie[who]);
const ids = (r) => r.body.fees.map((x) => x.id);

// Luis, 2026-12-01: "stylist alone". The stylist whose client it is
// confirms the no-show and approves or waives the fee; nobody else does.
test("a stylist reads and decides their own chair's fees, and only those", { skip }, async () => {
  await withFixtures(async (db, f, state) => {
    stripe(state, succeeded);
    const mine = await feeOn(db, f, f.r2);
    const waive = await feeOn(db, f, f.r2);
    const theirs = await feeOn(db, f, f.r1);
    const r = await list(f, 'stylist');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.canReview, true, 'they have a chair, so they decide');
    assert.deepEqual(ids(r).sort(), [mine.fee.id, waive.fee.id].sort());
    assert.ok(r.body.fees.every((x) => x.canDecide === true));
    assert.equal((await one(f, 'stylist', theirs.fee.id)).status, 404, 'another chair is not found');
    assert.equal((await patch(f, 'stylist', theirs.fee.id, 'approve')).status, 404);

    const yes = await patch(f, 'stylist', mine.fee.id, 'approve');
    assert.equal(yes.status, 200, JSON.stringify(yes.body));
    assert.equal(piCalls(state).length, 1, 'charged once they approve');
    const no = await patch(f, 'stylist', waive.fee.id, 'waive');
    assert.equal(no.status, 200, JSON.stringify(no.body));
    assert.equal((await feeRow(db, waive.fee.id)).status, 'waived');
  });
});

test("the owner sees every fee but decides none: approve and waive are the stylist's", { skip }, async () => {
  await withFixtures(async (db, f, state) => {
    stripe(state, succeeded);
    const fee = await feeOn(db, f, f.r1);
    const r = await list(f, 'owner');
    assert.ok(ids(r).includes(fee.fee.id), 'the owner sees it');
    assert.equal(r.body.fees.find((x) => x.id === fee.fee.id).canDecide, false);
    for (const action of ['approve', 'waive']) {
      const res = await patch(f, 'owner', fee.fee.id, action);
      assert.equal(res.status, 403, `${action}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.code, 'NOT_YOUR_FEE');
    }
    assert.equal(piCalls(state).length, 0);
    assert.equal((await feeRow(db, fee.fee.id)).status, 'pending_review');
  });
});

// Review, 2026-12-02: a stylist who has left has no login, so nobody can
// decide their clients' waiting fees. The owner or an admin may waive one
// (it charges nothing), never approve it.
test("a fee nobody can decide any more (the stylist left) can be waived by the owner, never approved", { skip }, async () => {
  await withFixtures(async (db, f, state) => {
    stripe(state, succeeded);
    const fee = await feeOn(db, f, f.r2);
    // As removing someone does: the login goes, the chair is switched off.
    await db.query('UPDATE stylists SET staff_user_id = NULL, active = false, removed_at = now() WHERE id = $1', [f.r2]);
    const row = (await list(f, 'owner')).body.fees.find((x) => x.id === fee.fee.id);
    assert.equal(row.canDecide, false);
    assert.equal(row.canWaive, true, 'nobody else can, so the owner may waive it');
    const approve = await patch(f, 'owner', fee.fee.id, 'approve');
    assert.equal(approve.status, 403, 'never approved by the owner');
    assert.equal(piCalls(state).length, 0);
    const waive = await patch(f, 'owner', fee.fee.id, 'waive');
    assert.equal(waive.status, 200, JSON.stringify(waive.body));
    assert.equal((await feeRow(db, fee.fee.id)).status, 'waived');
  });
});

test("a fee its stylist can still decide is not the owner's to waive", { skip }, async () => {
  await withFixtures(async (db, f, state) => {
    stripe(state, succeeded);
    const fee = await feeOn(db, f, f.r2);
    const row = (await list(f, 'owner')).body.fees.find((x) => x.id === fee.fee.id);
    assert.equal(row.canWaive, false);
    assert.equal((await patch(f, 'owner', fee.fee.id, 'waive')).status, 403);
  });
});

test('a manager reviews their own chair only; one with no chair sees none; the owner sees every fee', { skip }, async () => {
  await withFixtures(async (db, f, state) => {
    stripe(state, succeeded);
    const mine = await feeOn(db, f, f.r1);
    const other = await feeOn(db, f, f.r2);

    const r = await list(f, 'manager');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.canReview, true);
    assert.deepEqual(ids(r), [mine.fee.id], 'the other chair is not in the list');
    const [shown] = r.body.fees;
    assert.equal(shown.ref, mine.appt.ref);
    assert.equal(shown.client, 'ZZ Cof R Client');
    assert.equal(shown.stylist, 'ZZ Cof R1');
    assert.equal(shown.kind, 'no_show');
    assert.equal(shown.amountCents, 2500);
    assert.equal(shown.status, 'pending_review');
    assert.equal(shown.flaggedBy, 'ZZ Cof R owner');
    assert.ok(shown.flaggedAt);
    assert.equal(JSON.stringify(r.body).includes(PM), false, 'never the card id');

    assert.equal((await one(f, 'manager', other.fee.id)).status, 404);
    assert.equal((await one(f, 'manager', mine.fee.id)).body.fee.id, mine.fee.id);
    assert.equal((await patch(f, 'manager', other.fee.id, 'approve')).status, 404);
    assert.equal((await patch(f, 'manager', other.fee.id, 'waive')).status, 404);
    assert.equal((await feeRow(db, other.fee.id)).status, 'pending_review', 'untouched');
    assert.equal(piCalls(state).length, 0);

    const lone = await list(f, 'lone');
    assert.equal(lone.status, 200);
    assert.deepEqual(ids(lone), [], 'a manager with no chair sees none');
    assert.equal((await patch(f, 'lone', mine.fee.id, 'approve')).status, 404);

    const all = ids(await list(f, 'owner'));
    assert.ok(all.includes(mine.fee.id) && all.includes(other.fee.id), 'the owner sees both');
    assert.equal((await one(f, 'owner', other.fee.id)).status, 200);
    assert.equal(piCalls(state).length, 0);
  });
});

test('an approve charges once, off session, the agreed amount, to the visit\'s own card', { skip }, async () => {
  await withFixtures(async (db, f, state, box) => {
    stripe(state, succeeded);
    const { appt, fee } = await feeOn(db, f, f.r1);
    const r = await patch(f, 'manager', fee.id, 'approve');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.fee.status, 'charging', 'succeeded waits for the webhook');

    const calls = piCalls(state);
    assert.equal(calls.length, 1);
    const [{ params, headers }] = calls;
    assert.equal(params.off_session, true);
    assert.equal(params.confirm, true);
    assert.equal(params.amount, 2500, 'the fee row, never today\'s 9900');
    assert.equal(params.currency, 'usd');
    assert.equal(params.transfer_group, `booking_${appt.id}`);
    assert.equal(params.customer, CUS);
    assert.equal(params.payment_method, PM, 'the card on this visit, not the newer one');
    assert.deepEqual(params.metadata, { fee: fee.id, booking: appt.id, stylist: f.r1, tenant: f.t.id, attempt: 1 });
    assert.equal(headers['Idempotency-Key'], `fee-${fee.id}-a1`);

    const row = await feeRow(db, fee.id);
    assert.equal(row.status, 'charging');
    assert.equal(row.payment_intent_id, 'pi_zz_cof_r_1');
    assert.equal(row.attempts, 1);
    assert.equal(row.decided_by, f.manager.id);
    assert.ok(row.decided_at);
    assert.equal(row.amount_cents, 2500);
    assert.equal(box.mails.length, 0, 'no alert for a charge that went');

    const again = await patch(f, 'manager', fee.id, 'approve');
    assert.equal(again.status, 409, 'approved once');
    assert.equal((await patch(f, 'manager', fee.id, 'retry')).status, 409, 'nothing failed to try again');
    assert.equal((await patch(f, 'manager', fee.id, 'waive')).status, 409, 'too late to waive');
    assert.equal(piCalls(state).length, 1);
  });
});

test('two approves at the same time make one Stripe call', { skip }, async () => {
  await withFixtures(async (db, f, state) => {
    stripe(state, async (call) => {
      await new Promise((r) => { setTimeout(r, 150); });
      return succeeded(call);
    });
    const { fee } = await feeOn(db, f, f.r1);
    const both = await Promise.all([patch(f, 'manager', fee.id, 'approve'), patch(f, 'manager', fee.id, 'approve')]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409], JSON.stringify(both.map((r) => r.body)));
    assert.equal(piCalls(state).length, 1);
    assert.equal((await feeRow(db, fee.id)).attempts, 1);
  });
});

test('a decline sets failed and sends one alert, however many ways it is heard; Try again uses a new key', { skip }, async () => {
  await withFixtures(async (db, f, state, box) => {
    let answer = declined;
    stripe(state, (call) => answer(call));
    const { appt, fee } = await feeOn(db, f, f.r1);
    const r = await patch(f, 'manager', fee.id, 'approve');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.fee.status, 'failed');
    assert.equal(r.body.fee.error, 'Your card was declined.');
    let row = await feeRow(db, fee.id);
    assert.equal(row.status, 'failed');
    assert.equal(row.payment_intent_id, 'pi_zz_cof_r_1', 'kept so the webhook finds it');
    assert.equal(row.alerted_attempt, 1);

    assert.equal(box.mails.length, 1, 'one alert');
    const [mail] = box.mails;
    assert.equal(mail.to, INBOX);
    for (const want of [appt.ref, 'ZZ Cof R Client', 'ZZ Cof R1', '$25.00', 'Your card was declined.', 'No-show']) {
      assert.ok(mail.text.includes(want), `the alert says ${want}`);
    }
    for (const never of ['4242', 'visa', 'Visa', PM, CUS, '5555']) {
      assert.equal(`${mail.subject}\n${mail.text}\n${mail.html}`.includes(never), false, `no card details (${never})`);
    }

    // Stripe's webhook reports the same failed attempt: marked, but no second email.
    const w = await hook({
      id: 'evt_zz_cof_r_1', type: 'payment_intent.payment_failed',
      data: { object: { id: 'pi_zz_cof_r_1', object: 'payment_intent', last_payment_error: { message: 'Your card was declined.' } } },
    });
    assert.equal(w.status, 200, JSON.stringify(w.body));
    assert.equal(box.mails.length, 1, 'still one alert');
    assert.equal((await feeRow(db, fee.id)).status, 'failed');

    // Try again: a new attempt, so a new key, and this time the card takes it.
    answer = succeeded;
    const retry = await patch(f, 'manager', fee.id, 'retry');
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
    assert.equal(retry.body.fee.status, 'charging');
    const calls = piCalls(state);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].headers['Idempotency-Key'], `fee-${fee.id}-a1`);
    assert.equal(calls[1].headers['Idempotency-Key'], `fee-${fee.id}-a2`);
    assert.equal(calls[1].params.amount, 2500);
    row = await feeRow(db, fee.id);
    assert.equal(row.attempts, 2);
    assert.equal(row.payment_intent_id, 'pi_zz_cof_r_2');
    assert.equal(row.error, null, 'the old reason goes with the new attempt');
    assert.equal(box.mails.length, 1);
  });
});

test('the webhook alone reporting a failure sends the one alert, and the next attempt can alert again', { skip }, async () => {
  await withFixtures(async (db, f, state, box) => {
    // Stripe accepted the request; the bank's refusal arrives later, by webhook.
    stripe(state, (call) => ({ id: `pi_zz_cof_r_${call.n}`, object: 'payment_intent', status: 'processing' }));
    const { fee } = await feeOn(db, f, f.r1);
    assert.equal((await patch(f, 'manager', fee.id, 'approve')).body.fee.status, 'charging');
    const failed = (evt, pi) => hook({
      id: evt, type: 'payment_intent.payment_failed',
      data: { object: { id: pi, object: 'payment_intent', last_payment_error: { message: 'Insufficient funds.' } } },
    });
    assert.equal((await failed('evt_zz_cof_r_2', 'pi_zz_cof_r_1')).status, 200);
    assert.equal((await feeRow(db, fee.id)).status, 'failed');
    assert.equal(box.mails.length, 1);
    assert.ok(box.mails[0].text.includes('Insufficient funds.'));
    // The same failure again (a second event for one attempt): no more mail.
    await hook({
      id: 'evt_zz_cof_r_3', type: 'payment_intent.requires_action',
      data: { object: { id: 'pi_zz_cof_r_1', object: 'payment_intent', status: 'requires_action' } },
    });
    assert.equal(box.mails.length, 1);

    assert.equal((await patch(f, 'manager', fee.id, 'retry')).status, 200);
    assert.equal((await failed('evt_zz_cof_r_4', 'pi_zz_cof_r_2')).status, 200);
    assert.equal(box.mails.length, 2, 'a new attempt that fails is a new alert');
  });
});

test('a card that needs the client to authenticate is requires_action, alerted once', { skip }, async () => {
  await withFixtures(async (db, f, state, box) => {
    stripe(state, ({ n }) => {
      throw new StripeError('This payment requires authentication.', {
        status: 402, code: 'authentication_required', type: 'card_error', paymentIntentId: `pi_zz_cof_r_${n}`,
      });
    });
    const { fee } = await feeOn(db, f, f.r1, { kind: 'late_cancel' });
    const r = await patch(f, 'manager', fee.id, 'approve');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.fee.status, 'requires_action');
    assert.equal(box.mails.length, 1);
    assert.ok(box.mails[0].text.includes('Late cancel fee'));
  });
});

test('an answer that does not prove a failure leaves the fee charging, with no alert and no retry', { skip }, async () => {
  await withFixtures(async (db, f, state, box) => {
    stripe(state, () => { throw new Error('socket hang up'); });
    const { fee } = await feeOn(db, f, f.r1);
    const r = await patch(f, 'manager', fee.id, 'approve');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.fee.status, 'charging');
    const row = await feeRow(db, fee.id);
    assert.equal(row.status, 'charging', 'the charge may have gone through');
    assert.equal(row.attempts, 1);
    assert.equal(box.mails.length, 0);
    assert.equal((await patch(f, 'manager', fee.id, 'retry')).status, 409, 'never charged twice by a retry');
    assert.equal(piCalls(state).length, 1);
  });
});

/** Stripe's event for a PaymentIntent the app never heard back about, found by the metadata the approve gave it. */
const lostReplyEvent = (evt, type, pi, meta, extra = {}) => hook({
  id: evt, type,
  data: { object: { id: pi, object: 'payment_intent', metadata: meta, ...extra } },
});
// Stripe sends metadata back as strings.
const metaOf = (f, fee, attempt) => ({
  fee: fee.id, booking: fee.appointment_id, stylist: f.r1, tenant: f.t.id, attempt: String(attempt),
});

for (const [type, status, extra] of [
  ['payment_intent.payment_failed', 'failed', { last_payment_error: { message: 'Your card was declined.' } }],
  ['payment_intent.requires_action', 'requires_action', { status: 'requires_action' }],
]) {
  test(`a lost reply, then ${type}: the fee is found by its metadata and attempt, marked, and alerted once`, { skip }, async () => {
    await withFixtures(async (db, f, state, box) => {
      stripe(state, () => { throw new Error('socket hang up'); });
      const { fee } = await feeOn(db, f, f.r1);
      await patch(f, 'manager', fee.id, 'approve');
      let row = await feeRow(db, fee.id);
      assert.equal(row.status, 'charging');
      assert.equal(row.payment_intent_id, null, 'no reply, so no PaymentIntent id');

      const w = await lostReplyEvent(`evt_zz_cof_r_lost_${status}`, type, 'pi_zz_cof_r_lost', metaOf(f, fee, 1), extra);
      assert.equal(w.status, 200, JSON.stringify(w.body));
      assert.equal(w.body.result, status);
      row = await feeRow(db, fee.id);
      assert.equal(row.status, status);
      assert.equal(row.payment_intent_id, 'pi_zz_cof_r_lost', 'stored as it moves');
      assert.equal(row.alerted_attempt, 1);
      assert.equal(box.mails.length, 1, 'one alert');

      // Stripe resends under a new event id: found by its PaymentIntent now, still one email.
      await lostReplyEvent(`evt_zz_cof_r_lost_${status}_2`, type, 'pi_zz_cof_r_lost', metaOf(f, fee, 1), extra);
      assert.equal(box.mails.length, 1);
    });
  });
}

test("payment_failed for a bank that wants the client's approval keeps the fee as Needs the client's bank", { skip }, async () => {
  // Stripe sends payment_intent.payment_failed after an off-session charge
  // the bank wants authenticated (test card 4000 0027 6000 3184), carrying
  // last_payment_error.code authentication_required. The approve's own reply
  // already reads that as requires_action (fees.js); the event must not then
  // turn it into a plain Failed with Stripe's developer wording.
  await withFixtures(async (db, f, state, box) => {
    stripe(state, () => { throw new Error('socket hang up'); });
    const { fee } = await feeOn(db, f, f.r1);
    await patch(f, 'manager', fee.id, 'approve');
    const w = await lostReplyEvent('evt_zz_cof_r_auth', 'payment_intent.payment_failed', 'pi_zz_cof_r_auth', metaOf(f, fee, 1), {
      status: 'requires_payment_method',
      last_payment_error: {
        code: 'authentication_required',
        message: 'This payment requires authentication. If the customer is off session, ask them to return to your application and complete the payment.',
      },
    });
    assert.equal(w.status, 200, JSON.stringify(w.body));
    assert.equal(w.body.result, 'requires_action');
    const row = await feeRow(db, fee.id);
    assert.equal(row.status, 'requires_action', "shown as Needs the client's bank, with Try again and Waive");
    assert.equal(box.mails.length, 1, 'alerted once, as any failure');
  });
});

test('an event for an earlier attempt, or another salon, never touches the fee being charged', { skip }, async () => {
  await withFixtures(async (db, f, state, box) => {
    stripe(state, () => { throw new Error('socket hang up'); });
    const { fee } = await feeOn(db, f, f.r1);
    // Attempt 1 failed, and Try again is now charging attempt 2 with no reply yet.
    await db.query("UPDATE fee_charges SET status = 'failed', attempts = 1 WHERE id = $1::uuid", [fee.id]);
    assert.equal((await patch(f, 'manager', fee.id, 'retry')).status, 200);
    const before = await feeRow(db, fee.id);
    assert.equal(before.status, 'charging');
    assert.equal(before.attempts, 2);

    const fail = { last_payment_error: { message: 'Your card was declined.' } };
    const old = await lostReplyEvent('evt_zz_cof_r_old', 'payment_intent.payment_failed', 'pi_zz_cof_r_old', metaOf(f, fee, 1), fail);
    assert.equal(old.status, 200);
    assert.equal(old.body.result, 'ignored');

    const elsewhere = await lostReplyEvent('evt_zz_cof_r_other', 'payment_intent.payment_failed', 'pi_zz_cof_r_other',
      { ...metaOf(f, fee, 2), tenant: '00000000-0000-4000-8000-000000000000' }, fail);
    assert.equal(elsewhere.status, 200);
    assert.equal(elsewhere.body.result, 'ignored');

    const after = await feeRow(db, fee.id);
    assert.equal(after.status, 'charging');
    assert.equal(after.attempts, 2);
    assert.equal(after.payment_intent_id, null);
    assert.equal(after.error, null);
    assert.equal(box.mails.length, 0);
  });
});

test('a waive never calls Stripe; a reopened visit or one without its own card is refused', { skip }, async () => {
  await withFixtures(async (db, f, state) => {
    stripe(state, declined);
    const w = await feeOn(db, f, f.r1);
    const r = await patch(f, 'manager', w.fee.id, 'waive');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.fee.status, 'waived');
    const row = await feeRow(db, w.fee.id);
    assert.equal(row.status, 'waived');
    assert.equal(row.decided_by, f.manager.id);
    assert.equal(row.attempts, 0);
    assert.equal((await patch(f, 'manager', w.fee.id, 'approve')).status, 409, 'a waived fee stays waived');
    assert.equal(piCalls(state).length, 0);

    // A failed fee on a visit reopened since: nothing is owed any more.
    const reopened = await feeOn(db, f, f.r1, { feeStatus: 'failed' });
    await db.query("UPDATE appointments SET status = 'booked' WHERE id = $1::uuid", [reopened.appt.id]);
    const no = await patch(f, 'manager', reopened.fee.id, 'retry');
    assert.equal(no.status, 409);
    assert.match(no.body.error, /no longer/i);
    assert.equal((await feeRow(db, reopened.fee.id)).status, 'failed', 'left as it was');
    assert.equal((await feeRow(db, reopened.fee.id)).attempts, 0);

    // A late-cancel fee on a visit no longer cancelled, likewise.
    const lc = await feeOn(db, f, f.r1, { kind: 'late_cancel' });
    await db.query("UPDATE appointments SET status = 'completed' WHERE id = $1::uuid", [lc.appt.id]);
    assert.equal((await patch(f, 'manager', lc.fee.id, 'approve')).status, 409);

    // No card on the visit itself: never the client's other card.
    const bare = await feeOn(db, f, f.r1, { card: false });
    const nc = await patch(f, 'manager', bare.fee.id, 'approve');
    assert.equal(nc.status, 409);
    assert.match(nc.body.error, /card/i);
    assert.equal((await feeRow(db, bare.fee.id)).status, 'pending_review');

    assert.equal((await patch(f, 'manager', w.fee.id, 'zap')).status, 400, 'an unknown action');
    assert.equal((await patch(f, 'manager', 'not-a-fee', 'approve')).status, 404);
    assert.equal(piCalls(state).length, 0);
  });
});

test('two paths claiming the same failed attempt at once send one alert', { skip }, async () => {
  await withFixtures(async (db, f, state, box) => {
    const { fee } = await feeOn(db, f, f.r1, { feeStatus: 'failed' });
    await db.query("UPDATE fee_charges SET attempts = 1, error = 'Your card was declined.' WHERE id = $1::uuid", [fee.id]);
    const sent = await Promise.all([alertFeeFailed(fee.id), alertFeeFailed(fee.id), alertFeeFailed(fee.id)]);
    assert.deepEqual(sent.filter(Boolean).length, 1);
    assert.equal(box.mails.length, 1);
    assert.equal(state.calls.length, 0);
  });
});

test('the fee is charged with the customer the card was saved under, even after the visit moved to another client', { skip }, async () => {
  await withFixtures(async (db, f, state) => {
    stripe(state, succeeded);
    const { appt, fee } = await feeOn(db, f, f.r1);
    // A relink or a merge: the visit now belongs to a contact with another customer.
    const { rows: [other] } = await db.query(
      `INSERT INTO contacts (tenant_id, name, email, phone, source, status, stripe_customer_id)
       VALUES ($1::uuid, 'ZZ Cof R Other', 'zz-cof-r-other@example.com', '8135550192', 'test', 'booked', 'cus_zz_cof_r_other')
       RETURNING id`, [f.t.id]);
    await db.query('UPDATE appointments SET contact_id = $2::uuid WHERE id = $1::uuid', [appt.id, other.id]);
    const r = await patch(f, 'manager', fee.id, 'approve');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const [{ params }] = piCalls(state);
    assert.equal(params.customer, CUS, 'the card\'s own customer, not the new contact\'s');
    assert.equal(params.payment_method, PM);
  });
});

test('a visit whose card has no customer kept is refused in plain words, and nothing is charged', { skip }, async () => {
  await withFixtures(async (db, f, state) => {
    stripe(state, succeeded);
    const { appt, fee } = await feeOn(db, f, f.r1);
    await db.query('UPDATE appointments SET card_customer_id = NULL WHERE id = $1::uuid', [appt.id]);
    const r = await patch(f, 'manager', fee.id, 'approve');
    assert.equal(r.status, 409);
    assert.match(r.body.error, /saved before the app kept whose card it is/);
    assert.equal(piCalls(state).length, 0);
    assert.equal((await feeRow(db, fee.id)).status, 'pending_review');
  });
});

for (const [status, words] of [[401, /did not accept the app's access/], [403, /did not allow this charge/], [429, /busy/]]) {
  test(`Stripe refusing the request with ${status} charged nothing: the fee is failed in plain words and alerted once`, { skip }, async () => {
    await withFixtures(async (db, f, state, box) => {
      stripe(state, () => { throw new StripeError(`Stripe said ${status}`, { status, type: status === 429 ? 'rate_limit_error' : 'invalid_request_error' }); });
      const { fee } = await feeOn(db, f, f.r1);
      const r = await patch(f, 'manager', fee.id, 'approve');
      assert.equal(r.status, 200, JSON.stringify(r.body));
      const row = await feeRow(db, fee.id);
      assert.equal(row.status, 'failed', 'no charge was made, so it is not left charging');
      assert.match(row.error, words);
      assert.equal(box.mails.length, 1, 'the one alert');
      assert.equal((await patch(f, 'manager', fee.id, 'approve')).status, 409, 'Try again is the way on');
    });
  });
}
