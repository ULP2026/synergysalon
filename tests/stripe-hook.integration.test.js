/**
 * Stripe's signed webhook confirms a booking held for its card (card on file),
 * driven through the staff router's default export with a raw body stream, as
 * Vercel hands it over, and a stand-in Stripe (never the network). A ZZ
 * stylist is the only one the policy covers. Rows are named zz-cof- / ZZCOF
 * and removed before and after; the policy the salon had is put back, and
 * every key that could send for real is cleared for the test's duration.
 */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { Readable } from 'node:stream';
import test from 'node:test';

import { takeTurnsWithCardFixtures } from './card-fixtures-lock.js';

import { DateTime } from 'luxon';

import { availableSlots } from '../api/_lib/availability.js';
import { confirmCheckoutSession, releaseExpiredHolds, startCardCheckout } from '../api/_lib/card-hold.js';
import { pool } from '../api/_lib/db.js';
import { ensureSchema } from '../api/_lib/ensure-schema.js';
import { setGoogleReaderForTests } from '../api/_lib/google-busy.js';
import { StripeError, setStripeTransport } from '../api/_lib/stripe.js';
import enquiry from '../api/enquiry.js';
import router from '../api/staff/[action].js';

const skip = process.env.DATABASE_URL ? false : 'DATABASE_URL is not set';
takeTurnsWithCardFixtures();
const SLUG = 'zz-cof-h';
const POLICY = { on: true, windowHours: 24, graceMin: 20, stylists: [SLUG], version: 1 };
const SECRET = 'whsec_test_zz';
const SESSION = 'cs_zz_cof_hook';
const PM = 'pm_zz_cof_hook';
const SENDERS = ['RESEND_API_KEY', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET', 'TOKEN_KEY', 'STRIPE_WEBHOOK_SECRET', 'STRIPE_SECRET_KEY', 'STRIPE_CARD_FEES', 'STRIPE_CARD_FEES_LIVE'];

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

function callRoute(route, url, body, method = 'POST') {
  return new Promise((resolve) => {
    route({ method, url, headers: { host: 'localhost', origin: 'http://localhost' }, body }, respond(resolve));
  });
}

const sign = (raw, t = Math.floor(Date.now() / 1000), secret = SECRET) =>
  `t=${t},v1=${createHmac('sha256', secret).update(`${t}.`).update(raw).digest('hex')}`;

/**
 * The webhook through the router, its body a raw stream. Anything that reads
 * `req.body` before the stream fails the test: on Vercel that parses the body
 * and the signature can no longer be checked.
 */
function hook(event, { signature, raw } = {}) {
  const bytes = raw ?? Buffer.from(JSON.stringify(event));
  const req = Readable.from([bytes]);
  req.method = 'POST';
  req.url = '/api/staff/stripe-hook';
  req.query = { action: 'stripe-hook' };
  req.headers = { host: 'localhost', 'stripe-signature': signature ?? sign(bytes) };
  Object.defineProperty(req, 'body', { get() { throw new Error('req.body was read before the raw stream'); } });
  return new Promise((resolve) => { router(req, respond(resolve)); });
}

async function cleanup(db) {
  await db.query("DELETE FROM stripe_events WHERE id LIKE 'evt_zz_cof%'");
  await db.query("DELETE FROM fee_charges WHERE payment_intent_id LIKE 'pi_zz_cof%'");
  await db.query("DELETE FROM message_sends WHERE to_email LIKE 'zz-cof-%'");
  await db.query("DELETE FROM appointments WHERE guest_email LIKE 'zz-cof-%'");
  await db.query("DELETE FROM contacts WHERE email LIKE 'zz-cof-%'");
  await db.query("DELETE FROM stylist_hours WHERE stylist_id IN (SELECT id FROM stylists WHERE slug LIKE 'zz-cof-%')");
  await db.query("DELETE FROM stylist_services WHERE stylist_id IN (SELECT id FROM stylists WHERE slug LIKE 'zz-cof-%')");
  await db.query("DELETE FROM stylists WHERE slug LIKE 'zz-cof-%'");
  await db.query("DELETE FROM staff_users WHERE email LIKE 'zz-cof-%'");
  await db.query("DELETE FROM tenants WHERE slug LIKE 'zz-cof-%'");
}

async function setup(db) {
  await ensureSchema();
  const { rows: [t] } = await db.query(
    "SELECT id, slug, name, timezone, to_jsonb(tenants) -> 'noshow_policy' AS noshow_policy FROM tenants WHERE slug = 'synergy'",
  );
  const { rows: [u] } = await db.query(
    `INSERT INTO staff_users (tenant_id, email, password_hash, name, role, onboarded_at, google_ics)
     VALUES ($1, 'zz-cof-h@example.com', 'x', 'ZZ Cof H', 'stylist', now(), 'x') RETURNING id`, [t.id]);
  const { rows: [s] } = await db.query(
    `INSERT INTO stylists (tenant_id, slug, name, staff_user_id, active, service_details, noshow_fee_cents)
     VALUES ($1, $2, 'ZZ Cof H', $3, true, '{"lunch": false}'::jsonb, 2500) RETURNING id`, [t.id, SLUG, u.id]);
  await db.query(
    `INSERT INTO stylist_services (stylist_id, service_id)
     SELECT $1, id FROM services WHERE tenant_id = $2 AND active ON CONFLICT DO NOTHING`, [s.id, t.id]);
  for (let d = 0; d <= 6; d += 1) {
    await db.query("INSERT INTO stylist_hours (stylist_id, weekday, starts_at, ends_at) VALUES ($1, $2, '09:00', '17:00')", [s.id, d]);
  }
  await db.query('UPDATE tenants SET noshow_policy = $2::jsonb WHERE id = $1::uuid', [t.id, JSON.stringify(POLICY)]);
  setGoogleReaderForTests(async () => []);
  return { tenant: { ...t, noshow_policy: POLICY }, saved: t.noshow_policy };
}

const restorePolicy = (db, tenantId, p) => db.query('UPDATE tenants SET noshow_policy = $2::jsonb WHERE id = $1::uuid',
  [tenantId, p ? JSON.stringify(p) : null]);

/**
 * A stand-in Stripe: the customer, the Checkout (its metadata kept, so the
 * finished session carries exactly what startCardCheckout sent), the finished
 * session with its card expanded, the SetupIntent, and events by id (from
 * state.events; any other id is unknown to Stripe, as a 404).
 */
function stripe(state) {
  setStripeTransport(async (method, path, params, headers = {}) => {
    state.calls.push({ method, path, params, key: headers['Idempotency-Key'] || null });
    if (path === '/customers') {
      // One made for a booking that does not own its contact is its own.
      state.customer = String(headers['Idempotency-Key'] || '').startsWith('cus-appt-') ? 'cus_zz_cof_appt' : 'cus_zz_cof';
      return { id: state.customer };
    }
    if (method === 'POST' && path === '/checkout/sessions') {
      state.metadata = params.metadata;
      return { id: SESSION, url: 'https://checkout.stripe.test/c/pay/cs_zz_cof_hook' };
    }
    const si = () => ({
      id: 'seti_zz_cof', object: 'setup_intent', status: 'succeeded', metadata: state.metadata,
      payment_method: { id: PM, card: { brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2031 } },
    });
    if (method === 'GET' && path === `/checkout/sessions/${SESSION}`) {
      return {
        id: SESSION, object: 'checkout.session', mode: 'setup', status: 'complete', customer: state.customer || 'cus_zz_cof',
        metadata: state.sessionMetadata || state.metadata, setup_intent: si(),
      };
    }
    if (method === 'GET' && path === '/setup_intents/seti_zz_cof') return si();
    if (method === 'GET' && path.startsWith('/events/')) {
      const ev = (state.events || {})[decodeURIComponent(path.slice('/events/'.length))];
      if (ev) return ev;
      throw new StripeError('No such event', { status: 404, code: 'resource_missing' });
    }
    throw new Error(`unexpected Stripe call ${method} ${path}`);
  });
}

/** A held booking for this guest, with its Checkout started. */
async function hold(db, tenant, state, { email, session, hour, own = true, phone = '8135550188' }) {
  const day = DateTime.now().setZone(tenant.timezone).plus({ days: 12 }).set({ hour, minute: 0, second: 0, millisecond: 0 });
  const r = await callRoute(enquiry, '/api/enquiry?salon=synergy', {
    sessionId: session, name: 'ZZ Cof Hook', email, phone, complete: true, stylistSlug: SLUG,
    serviceLabel: "Women's cut", services: ["Women's cut"],
    month: day.toFormat('LLLL yyyy'), day: String(day.day), time: day.toFormat('h:mm a'),
  });
  assert.equal(r.body.cardRequired, true, 'the booking is held for a card');
  const { rows: [a] } = await db.query(
    'SELECT id, ref, contact_id FROM appointments WHERE guest_email = $1 ORDER BY created_at DESC LIMIT 1', [email]);
  // The contact is this session's own, as main's session guard (066) marks
  // it with session_at; this branch's survey does not write session_at yet.
  if (own) {
    await db.query('UPDATE contacts SET session_at = now() WHERE id = $1::uuid AND session_id = $2::text', [a.contact_id, session]);
  }
  await startCardCheckout(db, tenant, a.id, { origin: 'https://zz.example' });
  assert.equal(state.metadata.appointment_id, a.id, 'the Checkout names its appointment');
  assert.equal(state.metadata.tenant_id, tenant.id, 'and its salon');
  return { ...a, day };
}

const completed = (id, state) => ({
  id, type: 'checkout.session.completed',
  data: { object: { id: SESSION, object: 'checkout.session', mode: 'setup', metadata: state.metadata } },
});

const row = async (db, id) => (await db.query(
  `SELECT status, hold_until, card_pm_id, card_brand, card_last4, card_saved_at, card_source, consent_at, card_customer_id
     FROM appointments WHERE id = $1`, [id])).rows[0];
const contact = async (db, id) => (await db.query(
  `SELECT card_pm_id, card_brand, card_last4, card_exp_month, card_exp_year, card_saved_at, card_on_file
     FROM contacts WHERE id = $1`, [id])).rows[0];
const confirmations = (box, email) => box.mails.filter((m) => [].concat(m.to).includes(email) && /^You are booked in/.test(m.subject)).length;

test('a signed checkout.session.completed confirms the hold, keeps the card, and sends one confirmation', { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const restoreEnv = quietEnv();
  const box = mailbox();
  const state = { calls: [] };
  const { tenant, saved } = await setup(db);
  try {
    stripe(state);
    const email = 'zz-cof-hook@example.com';
    const a = await hold(db, tenant, state, { email, session: 'zzcofhook01', hour: 10 });
    await db.query("UPDATE appointments SET consent_at = now() - interval '1 hour' WHERE id = $1", [a.id]);
    assert.equal(confirmations(box, email), 0, 'nothing sent while held');

    const r = await hook(completed('evt_zz_cof_1', state));
    assert.equal(r.status, 200);
    assert.equal(r.body.result, 'confirmed');
    const after = await row(db, a.id);
    assert.equal(after.status, 'booked');
    assert.equal(after.hold_until, null, 'the hold is cleared');
    assert.equal(after.card_pm_id, PM);
    assert.equal(after.card_brand, 'visa');
    assert.equal(after.card_last4, '4242');
    assert.equal(after.card_source, 'new');
    assert.equal(after.card_customer_id, 'cus_zz_cof', 'the customer it was saved under, from Stripe');
    assert.ok(after.card_saved_at);
    assert.ok(Date.now() - new Date(after.consent_at) < 60000, 'consent is the moment the card was saved at Checkout');
    const c = await contact(db, a.contact_id);
    assert.deepEqual(
      { pm: c.card_pm_id, brand: c.card_brand, last4: c.card_last4, m: c.card_exp_month, y: c.card_exp_year, on: c.card_on_file },
      { pm: PM, brand: 'visa', last4: '4242', m: 12, y: 2031, on: true },
      'the card is kept on the client for next time',
    );
    assert.ok(c.card_saved_at);
    assert.equal(confirmations(box, email), 1, 'one confirmation');
    assert.ok(state.calls.some((x) => x.method === 'GET' && x.path === `/checkout/sessions/${SESSION}`),
      'the card is read from Stripe, not from the event');
    assert.ok(!state.calls.some((x) => x.path.startsWith('/events/')), 'a signed body is not looked up again');

    // Stripe sends it again: answered, and nothing happens.
    const again = await hook(completed('evt_zz_cof_1', state));
    assert.equal(again.status, 200);
    assert.equal(again.body.duplicate, true);
    assert.equal(confirmations(box, email), 1, 'no second confirmation');

    // The SetupIntent's own event for the same card, and a second session
    // event: the appointment is already confirmed, so nothing more is sent.
    const si = await hook({
      id: 'evt_zz_cof_2', type: 'setup_intent.succeeded',
      data: { object: { id: 'seti_zz_cof', object: 'setup_intent', status: 'succeeded', payment_method: PM, metadata: state.metadata } },
    });
    assert.equal(si.status, 200);
    assert.equal(si.body.result, 'ignored');
    const other = await hook(completed('evt_zz_cof_3', state));
    assert.equal(other.body.result, 'ignored');
    assert.equal(confirmations(box, email), 1, 'still one confirmation');
  } finally {
    setStripeTransport(null);
    box.restore();
    restoreEnv();
    await restorePolicy(db, tenant.id, saved);
    await cleanup(db);
  }
});

test('setup_intent.succeeded confirms the hold when the session event is missing', { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const restoreEnv = quietEnv();
  const box = mailbox();
  const state = { calls: [] };
  const { tenant, saved } = await setup(db);
  try {
    stripe(state);
    const email = 'zz-cof-seti@example.com';
    const a = await hold(db, tenant, state, { email, session: 'zzcofhook02', hour: 11 });
    const r = await hook({
      id: 'evt_zz_cof_4', type: 'setup_intent.succeeded',
      data: { object: { id: 'seti_zz_cof', object: 'setup_intent', status: 'succeeded', payment_method: PM, metadata: state.metadata } },
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.result, 'confirmed');
    assert.equal((await row(db, a.id)).card_pm_id, PM);
    assert.equal(confirmations(box, email), 1);
  } finally {
    setStripeTransport(null);
    box.restore();
    restoreEnv();
    await restorePolicy(db, tenant.id, saved);
    await cleanup(db);
  }
});

test('a bad signature gets 400, an unset secret 503, and neither is recorded', { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const restoreEnv = quietEnv();
  try {
    const event = { id: 'evt_zz_cof_5', type: 'account.updated', data: { object: {} } };
    const raw = Buffer.from(JSON.stringify(event));
    const wrong = await hook(event, { raw, signature: sign(raw, undefined, 'whsec_other_zz') });
    assert.equal(wrong.status, 400);
    const changed = await hook(event, { raw: Buffer.from(`${raw} `), signature: sign(raw) });
    assert.equal(changed.status, 400);
    const none = await hook(event, { raw, signature: '' });
    assert.equal(none.status, 400);
    delete process.env.STRIPE_WEBHOOK_SECRET;
    const unset = await hook(event, { raw });
    assert.equal(unset.status, 503);
    const { rows } = await db.query("SELECT 1 FROM stripe_events WHERE id = 'evt_zz_cof_5'");
    assert.equal(rows.length, 0);
  } finally {
    restoreEnv();
    await cleanup(db);
  }
});

test('a completed session for a released hold keeps the card on the client, frees the slot and says so', { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const restoreEnv = quietEnv();
  const box = mailbox();
  const state = { calls: [] };
  const { tenant, saved } = await setup(db);
  try {
    stripe(state);
    const email = 'zz-cof-late@example.com';
    const a = await hold(db, tenant, state, { email, session: 'zzcofhook03', hour: 14 });
    await db.query("UPDATE appointments SET hold_until = now() - interval '1 minute' WHERE id = $1", [a.id]);
    assert.equal(await releaseExpiredHolds(db, tenant.id), 1);

    const r = await hook(completed('evt_zz_cof_6', state));
    assert.equal(r.status, 200);
    assert.equal(r.body.result, 'released');
    const after = await row(db, a.id);
    assert.equal(after.status, 'cancelled', 'the released booking stays released');
    assert.equal(after.card_pm_id, null, 'nothing is stored on it');
    assert.equal(after.card_source, null);
    assert.equal((await contact(db, a.contact_id)).card_pm_id, PM, 'the client chose to save the card, so it is kept');
    assert.equal(confirmations(box, email), 0, 'no confirmation');
    const told = box.mails.filter((m) => [].concat(m.to).includes(email));
    assert.equal(told.length, 1, 'one email');
    assert.match(told[0].text, /released before your card was saved/i);
    assert.match(told[0].text, /book again/i);

    const { days } = await availableSlots(db, tenant, {
      serviceSlug: 'womens-cut', stylistSlug: SLUG, google: true, minLeadMin: 0,
      fromDate: a.day.toISODate(), toDate: a.day.toISODate(),
    });
    assert.ok(days.flatMap((d) => d.slots).some((s) => DateTime.fromISO(s.start).toMillis() === a.day.toMillis()),
      'the time is offered again');

    // Stripe also sends the SetupIntent's event for the same card, and the
    // guest comes back to the manage page: still released, and nothing more sent.
    const si = await hook({
      id: 'evt_zz_cof_15', type: 'setup_intent.succeeded',
      data: { object: { id: 'seti_zz_cof', object: 'setup_intent', status: 'succeeded', payment_method: PM, metadata: state.metadata } },
    });
    assert.equal(si.status, 200);
    assert.equal(si.body.result, 'released');
    assert.equal(await confirmCheckoutSession(db, tenant, SESSION), 'released');
    assert.equal(box.mails.filter((m) => [].concat(m.to).includes(email)).length, 1, 'still one email');
    const { rows: logged } = await db.query(
      "SELECT status, contact_id, subject FROM message_sends WHERE appointment_id = $1 AND kind = 'hold_released'", [a.id]);
    assert.equal(logged.length, 1, 'one hold_released row');
    assert.equal(logged[0].status, 'sent');
    assert.equal(logged[0].contact_id, a.contact_id, 'on the client, so it shows on their Activity');
    assert.equal(logged[0].subject, told[0].subject);
  } finally {
    setStripeTransport(null);
    box.restore();
    restoreEnv();
    await restorePolicy(db, tenant.id, saved);
    await cleanup(db);
  }
});

test('a session naming an appointment of another salon is ignored', { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const restoreEnv = quietEnv();
  const box = mailbox();
  const state = { calls: [] };
  const { tenant, saved } = await setup(db);
  try {
    stripe(state);
    const { rows: [other] } = await db.query(
      "INSERT INTO tenants (slug, name, timezone) VALUES ('zz-cof-other', 'ZZ Cof Other', 'America/New_York') RETURNING id");
    const email = 'zz-cof-cross@example.com';
    const a = await hold(db, tenant, state, { email, session: 'zzcofhook04', hour: 15 });
    // The other salon's session, naming this salon's appointment.
    state.sessionMetadata = { ...state.metadata, tenant_id: other.id };
    const event = completed('evt_zz_cof_7', state);
    event.data.object.metadata = state.sessionMetadata;
    const r = await hook(event);
    assert.equal(r.status, 200);
    assert.equal(r.body.result, 'ignored');
    const after = await row(db, a.id);
    assert.equal(after.card_pm_id, null);
    assert.ok(after.hold_until, 'still held');
    assert.equal((await contact(db, a.contact_id)).card_pm_id, null);
    assert.equal(box.mails.filter((m) => [].concat(m.to).includes(email)).length, 0);
  } finally {
    setStripeTransport(null);
    box.restore();
    restoreEnv();
    await restorePolicy(db, tenant.id, saved);
    await cleanup(db);
  }
});

test('a failed or authentication-needing fee charge is marked on its fee; other events are only recorded', { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const restoreEnv = quietEnv();
  const box = mailbox();
  const state = { calls: [] };
  const { tenant, saved } = await setup(db);
  try {
    stripe(state);
    const a = await hold(db, tenant, state, { email: 'zz-cof-fee@example.com', session: 'zzcofhook05', hour: 16 });
    const { rows: [fee] } = await db.query(
      `INSERT INTO fee_charges (tenant_id, appointment_id, kind, amount_cents, status, payment_intent_id)
       VALUES ($1, $2, 'no_show', 2500, 'charging', 'pi_zz_cof_1') RETURNING id`, [tenant.id, a.id]);
    const failed = await hook({
      id: 'evt_zz_cof_8', type: 'payment_intent.payment_failed',
      data: { object: { id: 'pi_zz_cof_1', object: 'payment_intent', last_payment_error: { message: 'Your card was declined.' } } },
    });
    assert.equal(failed.status, 200);
    let f = (await db.query('SELECT status, error FROM fee_charges WHERE id = $1', [fee.id])).rows[0];
    assert.equal(f.status, 'failed');
    assert.equal(f.error, 'Your card was declined.');

    const action = await hook({
      id: 'evt_zz_cof_9', type: 'payment_intent.requires_action',
      data: { object: { id: 'pi_zz_cof_1', object: 'payment_intent', status: 'requires_action' } },
    });
    assert.equal(action.status, 200);
    f = (await db.query('SELECT status FROM fee_charges WHERE id = $1', [fee.id])).rows[0];
    assert.equal(f.status, 'requires_action');

    for (const [id, type] of [['evt_zz_cof_10', 'account.updated'], ['evt_zz_cof_11', 'transfer.created'], ['evt_zz_cof_12', 'transfer.reversed']]) {
      const r = await hook({ id, type, data: { object: { id: 'zz' } } });
      assert.equal(r.status, 200, type);
      const { rows } = await db.query('SELECT type FROM stripe_events WHERE id = $1', [id]);
      assert.equal(rows[0]?.type, type, `${type} is recorded`);
    }
  } finally {
    setStripeTransport(null);
    box.restore();
    restoreEnv();
    await restorePolicy(db, tenant.id, saved);
    await cleanup(db);
  }
});

test('a body Vercel already holds as a string or Buffer is verified too', { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const restoreEnv = quietEnv();
  try {
    for (const [id, as] of [['evt_zz_cof_13', String], ['evt_zz_cof_14', Buffer.from]]) {
      const raw = JSON.stringify({ id, type: 'account.updated', data: { object: {} } });
      const r = await new Promise((resolve) => {
        const req = Readable.from([]);
        Object.assign(req, {
          method: 'POST', url: '/api/staff/stripe-hook', query: { action: 'stripe-hook' },
          headers: { host: 'localhost', 'stripe-signature': sign(raw) }, body: as(raw),
        });
        router(req, respond(resolve));
      });
      assert.equal(r.status, 200, `a ${as === String ? 'string' : 'Buffer'} body`);
    }
  } finally {
    restoreEnv();
    await cleanup(db);
  }
});

test('both events for a released hold at the same moment send one notice', { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const restoreEnv = quietEnv();
  const box = mailbox();
  const state = { calls: [] };
  const { tenant, saved } = await setup(db);
  try {
    stripe(state);
    const email = 'zz-cof-race@example.com';
    const a = await hold(db, tenant, state, { email, session: 'zzcofhook06', hour: 9 });
    await db.query("UPDATE appointments SET hold_until = now() - interval '1 minute' WHERE id = $1", [a.id]);
    assert.equal(await releaseExpiredHolds(db, tenant.id), 1);
    const results = await Promise.all([
      hook(completed('evt_zz_cof_16', state)),
      hook({
        id: 'evt_zz_cof_17', type: 'setup_intent.succeeded',
        data: { object: { id: 'seti_zz_cof', object: 'setup_intent', status: 'succeeded', payment_method: PM, metadata: state.metadata } },
      }),
      confirmCheckoutSession(db, tenant, SESSION),
    ]);
    assert.deepEqual([results[0].body.result, results[1].body.result, results[2]], ['released', 'released', 'released']);
    assert.equal(box.mails.filter((m) => [].concat(m.to).includes(email)).length, 1, 'one email');
    const { rows } = await db.query(
      "SELECT 1 FROM message_sends WHERE appointment_id = $1 AND kind = 'hold_released'", [a.id]);
    assert.equal(rows.length, 1, 'one hold_released row');
  } finally {
    setStripeTransport(null);
    box.restore();
    restoreEnv();
    await restorePolicy(db, tenant.id, saved);
    await cleanup(db);
  }
});

/**
 * The webhook as Vercel may hand it over: the stream already read, and only
 * the parsed JSON left on req.body, with nothing to check a signature against.
 */
function hookParsed(body, headers = {}) {
  return new Promise((resolve) => {
    const req = Readable.from([]);
    Object.assign(req, {
      method: 'POST', url: '/api/staff/stripe-hook', query: { action: 'stripe-hook' },
      headers: { host: 'localhost', ...headers }, body,
    });
    router(req, respond(resolve));
  });
}

test('a parsed body is looked up by its id, and only Stripe\'s copy is acted on', { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const restoreEnv = quietEnv();
  const box = mailbox();
  const state = { calls: [] };
  const { tenant, saved } = await setup(db);
  try {
    stripe(state);
    const email = 'zz-cof-parsed@example.com';
    const a = await hold(db, tenant, state, { email, session: 'zzcofhook07', hour: 12 });
    // Stripe's own copy of the event.
    state.events = { evt_zz_cof_20: completed('evt_zz_cof_20', state) };
    // What was posted: the same id, but another type and metadata naming no
    // real booking. If any of it were believed, nothing would be confirmed.
    const forged = {
      id: 'evt_zz_cof_20', type: 'account.updated',
      data: { object: { id: 'cs_zz_cof_forged', mode: 'setup', metadata: { ...state.metadata, appointment_id: '00000000-0000-4000-8000-000000000000' } } },
    };
    const r = await hookParsed(forged, { 'stripe-signature': 't=1,v1=00' });
    assert.equal(r.status, 200);
    assert.equal(r.body.result, 'confirmed', "Stripe's copy decided what happened");
    assert.equal((await row(db, a.id)).card_pm_id, PM, 'on the booking Stripe named');
    assert.ok(state.calls.some((x) => x.method === 'GET' && x.path === '/events/evt_zz_cof_20'), 'the event was read from Stripe');
    assert.ok(!state.calls.some((x) => x.path.includes('cs_zz_cof_forged')), 'the posted session was never asked for');
    const { rows } = await db.query("SELECT type FROM stripe_events WHERE id = 'evt_zz_cof_20'");
    assert.equal(rows[0]?.type, 'checkout.session.completed', "recorded as Stripe's type, not the posted one");
    assert.equal(confirmations(box, email), 1);
  } finally {
    setStripeTransport(null);
    box.restore();
    restoreEnv();
    await restorePolicy(db, tenant.id, saved);
    await cleanup(db);
  }
});

test('a parsed body with an id Stripe does not know, or no id at all, gets 400 and is not recorded', { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const restoreEnv = quietEnv();
  const state = { calls: [], events: {} };
  try {
    stripe(state);
    const unknown = await hookParsed({ id: 'evt_zz_cof_unknown', type: 'checkout.session.completed', data: { object: {} } });
    assert.equal(unknown.status, 400);
    assert.ok(state.calls.some((x) => x.path === '/events/evt_zz_cof_unknown'), 'Stripe was asked');
    const { rows } = await db.query("SELECT 1 FROM stripe_events WHERE id = 'evt_zz_cof_unknown'");
    assert.equal(rows.length, 0, 'not recorded');

    state.calls.length = 0;
    for (const body of [{ id: 'zz_not_an_event' }, { type: 'checkout.session.completed' }, null, { id: 'evt_zz/../x' }]) {
      const r = await hookParsed(body);
      assert.equal(r.status, 400, JSON.stringify(body));
    }
    assert.equal(state.calls.length, 0, 'nothing that is not an event id is looked up');
  } finally {
    setStripeTransport(null);
    restoreEnv();
    await cleanup(db);
  }
});

test('a stranger who books with a client\'s phone and saves a card leaves the client\'s record as it was', { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const restoreEnv = quietEnv();
  const box = mailbox();
  const state = { calls: [] };
  const { tenant, saved } = await setup(db);
  try {
    stripe(state);
    const { rows: [client] } = await db.query(
      `INSERT INTO contacts (tenant_id, name, email, phone, source, status, stripe_customer_id,
                             card_pm_id, card_brand, card_last4, card_exp_month, card_exp_year, card_on_file, card_email, card_phone)
       VALUES ($1::uuid, 'ZZ Cof Client', 'zz-cof-client@example.com', '8135550166', 'test', 'booked', 'cus_zz_cof_client',
               'pm_zz_cof_client_old', 'mastercard', '5454', 3, 2030, true, 'zz-cof-client@example.com', '8135550166')
       RETURNING *`, [tenant.id]);
    const a = await hold(db, tenant, state, {
      email: 'zz-cof-stranger@example.com', session: 'zzcofstranger', hour: 15, own: false, phone: '8135550166',
    });
    assert.equal(a.contact_id, client.id, 'the booking was linked to the client by the typed phone');
    assert.ok(state.calls.some((x) => x.path === '/customers' && x.key === `cus-appt-${a.id}`),
      'a Stripe customer of its own, not the client\'s');

    const r = await hook(completed('evt_zz_cof_stranger', state));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.result, 'confirmed');
    const after = await row(db, a.id);
    assert.deepEqual([after.card_pm_id, after.card_customer_id], [PM, 'cus_zz_cof_appt'], 'the card is on the visit, enough for its fee');
    const { rows: [c] } = await db.query(
      `SELECT stripe_customer_id, card_pm_id, card_brand, card_last4, card_exp_month, card_exp_year, card_on_file,
              card_email, card_phone, card_saved_at FROM contacts WHERE id = $1::uuid`, [client.id]);
    assert.deepEqual(c, {
      stripe_customer_id: 'cus_zz_cof_client', card_pm_id: 'pm_zz_cof_client_old', card_brand: 'mastercard', card_last4: '5454',
      card_exp_month: 3, card_exp_year: 2030, card_on_file: true, card_email: 'zz-cof-client@example.com',
      card_phone: '8135550166', card_saved_at: null,
    }, 'the client\'s card, customer and card contact details are untouched');
  } finally {
    setStripeTransport(null);
    box.restore();
    restoreEnv();
    await restorePolicy(db, tenant.id, saved);
    await cleanup(db);
  }
});

test('an event whose run was killed is run again by the resend after five minutes; a fresh one is a duplicate', { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const restoreEnv = quietEnv();
  try {
    await ensureSchema();
    const event = (id) => ({ id, type: 'account.updated', data: { object: {} } });
    await db.query(
      `INSERT INTO stripe_events (id, type, received_at) VALUES
         ('evt_zz_cof_killed', 'account.updated', now() - interval '6 minutes'),
         ('evt_zz_cof_running', 'account.updated', now() - interval '1 minute')`);
    const killed = await hook(event('evt_zz_cof_killed'));
    assert.equal(killed.status, 200, JSON.stringify(killed.body));
    assert.equal(killed.body.duplicate, undefined, 'claimed again and run');
    assert.equal(killed.body.result, 'recorded');
    const { rows: [k] } = await db.query("SELECT processed_at FROM stripe_events WHERE id = 'evt_zz_cof_killed'");
    assert.ok(k.processed_at, 'marked done once it ran');
    assert.equal((await hook(event('evt_zz_cof_killed'))).body.duplicate, true, 'done now: a duplicate');

    const running = await hook(event('evt_zz_cof_running'));
    assert.equal(running.body.duplicate, true, 'may still be running: a duplicate');
    const { rows: [r] } = await db.query("SELECT processed_at FROM stripe_events WHERE id = 'evt_zz_cof_running'");
    assert.equal(r.processed_at, null);

    const fresh = await hook(event('evt_zz_cof_fresh'));
    assert.equal(fresh.body.result, 'recorded');
    const { rows: [f] } = await db.query("SELECT processed_at FROM stripe_events WHERE id = 'evt_zz_cof_fresh'");
    assert.ok(f.processed_at);
  } finally {
    restoreEnv();
    await cleanup(db);
  }
});

test('with card fees off, a card being saved is answered 503 and not recorded, so Stripe sends it again', { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const restoreEnv = quietEnv();
  try {
    setStripeTransport(null);
    const r = await hook({ id: 'evt_zz_cof_off', type: 'checkout.session.completed', data: { object: { mode: 'setup' } } });
    assert.equal(r.status, 503);
    const { rows } = await db.query("SELECT 1 FROM stripe_events WHERE id = 'evt_zz_cof_off'");
    assert.equal(rows.length, 0);
  } finally {
    restoreEnv();
    await cleanup(db);
  }
});
