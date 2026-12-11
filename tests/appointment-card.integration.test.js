/**
 * The guest's manage page finishes a booking held for a card (card on file):
 * Add a new card (Stripe's Checkout, confirmed on the way back), or Use my
 * card on file, only after a code sent to the contact on record or a signed
 * link. Driven through the real /api/appointment handler with a stand-in
 * Stripe and a stand-in Resend, so nothing leaves the machine. A ZZ stylist is
 * the only one the policy covers. Rows are named zz-cof- / ZZCOF and removed
 * before and after; the policy the salon had is put back.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { takeTurnsWithCardFixtures } from './card-fixtures-lock.js';

import { DateTime } from 'luxon';

import { cardLinkToken, maskEmail, maskPhone, sendCardCode, verifyCardCode } from '../api/_lib/card-codes.js';
import { confirmCheckoutSession, releaseHold } from '../api/_lib/card-hold.js';
import { pool } from '../api/_lib/db.js';
import { ensureSchema } from '../api/_lib/ensure-schema.js';
import { setGoogleReaderForTests } from '../api/_lib/google-busy.js';
import { StripeError, setStripeTransport } from '../api/_lib/stripe.js';
import appointmentRoute from '../api/appointment.js';
import enquiry from '../api/enquiry.js';
import services from '../api/services.js';

const skip = process.env.DATABASE_URL ? false : 'DATABASE_URL is not set';
takeTurnsWithCardFixtures();
const SLUG = 'zz-cof-m';
const POLICY = { on: true, windowHours: 24, graceMin: 20, stylists: [SLUG], version: 1 };
const CHECKOUT_URL = 'https://checkout.stripe.test/c/pay/cs_zz_cof_m';
const SESSION = 'cs_zz_cof_m';
const SAVED_PM = 'pm_zz_cof_saved';
const NEW_PM = 'pm_zz_cof_new';
const CARD_DOWN = 'Online booking is unavailable right now. Please call 813.654.2055.';
const SENDERS = ['RESEND_API_KEY', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET', 'TOKEN_KEY', 'STRIPE_WEBHOOK_SECRET', 'SESSION_SECRET'];

/** Clears every key that could reach a real provider, and puts them back. */
function quietEnv() {
  const saved = Object.fromEntries(SENDERS.map((k) => [k, process.env[k]]));
  for (const k of SENDERS) delete process.env[k];
  // Signs the card links; a test value, never a real one.
  process.env.SESSION_SECRET = 'zz-cof-link-secret';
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

function callRoute(route, url, body, method = 'POST') {
  return new Promise((resolve) => {
    const out = {
      statusCode: 200, headers: {},
      status(c) { this.statusCode = c; return this; },
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; return this; },
      end(text) { resolve({ status: this.statusCode, body: text ? JSON.parse(text) : null }); },
    };
    route({ method, url, headers: { host: 'localhost', origin: 'http://localhost' }, body }, out);
  });
}

const page = (a, extra = '') => `/api/appointment?salon=synergy&ref=${a.ref}&t=${encodeURIComponent(a.manage_token)}${extra}`;
const get = (a, extra) => callRoute(appointmentRoute, page(a, extra), undefined, 'GET');
const post = (a, body, extra) => callRoute(appointmentRoute, page(a, extra), body, 'POST');

async function cleanup(db) {
  await db.query(`DELETE FROM card_codes WHERE appointment_id IN (SELECT id FROM appointments WHERE guest_email LIKE 'zz-cof-%')
                     OR contact_id IN (SELECT id FROM contacts WHERE email LIKE 'zz-cof-%')`);
  await db.query("DELETE FROM message_sends WHERE to_email LIKE 'zz-cof-%'");
  // A late cancel leaves a fee, which holds its appointment (ON DELETE RESTRICT).
  await db.query("DELETE FROM fee_charges WHERE appointment_id IN (SELECT id FROM appointments WHERE guest_email LIKE 'zz-cof-%')");
  await db.query("DELETE FROM appointments WHERE guest_email LIKE 'zz-cof-%'");
  await db.query("DELETE FROM contacts WHERE email LIKE 'zz-cof-%'");
  await db.query("DELETE FROM stylist_hours WHERE stylist_id IN (SELECT id FROM stylists WHERE slug LIKE 'zz-cof-%')");
  await db.query("DELETE FROM stylist_services WHERE stylist_id IN (SELECT id FROM stylists WHERE slug LIKE 'zz-cof-%')");
  await db.query("DELETE FROM stylists WHERE slug LIKE 'zz-cof-%'");
  await db.query("DELETE FROM staff_users WHERE email LIKE 'zz-cof-%'");
}

async function setup(db) {
  await ensureSchema();
  const { rows: [t] } = await db.query(
    "SELECT id, slug, name, timezone, to_jsonb(tenants) -> 'noshow_policy' AS noshow_policy FROM tenants WHERE slug = 'synergy'",
  );
  const { rows: [u] } = await db.query(
    `INSERT INTO staff_users (tenant_id, email, password_hash, name, role, onboarded_at, google_ics)
     VALUES ($1, 'zz-cof-m@example.com', 'x', 'ZZ Cof M', 'stylist', now(), 'x') RETURNING id`, [t.id]);
  const { rows: [s] } = await db.query(
    `INSERT INTO stylists (tenant_id, slug, name, staff_user_id, active, service_details, noshow_fee_cents)
     VALUES ($1, $2, 'ZZ Cof M', $3, true, '{"lunch": false}'::jsonb, 2500) RETURNING id`, [t.id, SLUG, u.id]);
  await db.query(
    `INSERT INTO stylist_services (stylist_id, service_id)
     SELECT $1, id FROM services WHERE tenant_id = $2 AND active ON CONFLICT DO NOTHING`, [s.id, t.id]);
  for (let d = 0; d <= 6; d += 1) {
    await db.query("INSERT INTO stylist_hours (stylist_id, weekday, starts_at, ends_at) VALUES ($1, $2, '07:00', '21:00')", [s.id, d]);
  }
  await db.query('UPDATE tenants SET noshow_policy = $2::jsonb WHERE id = $1::uuid', [t.id, JSON.stringify(POLICY)]);
  setGoogleReaderForTests(async () => []);
  return { tenant: { ...t, noshow_policy: POLICY }, saved: t.noshow_policy };
}

const restorePolicy = (db, tenantId, p) => db.query('UPDATE tenants SET noshow_policy = $2::jsonb WHERE id = $1::uuid',
  [tenantId, p ? JSON.stringify(p) : null]);

/** A stand-in Stripe: the customer, the Checkout, and the finished session naming `state.forAppointment`. */
function stripe(state) {
  setStripeTransport(async (method, path, params) => {
    state.calls.push({ method, path, params });
    if (state.down) throw new StripeError('Stripe is having a moment', { status: 500 });
    if (path === '/customers') return { id: 'cus_zz_cof_m' };
    if (method === 'POST' && path === '/checkout/sessions') {
      state.metadata = params.metadata;
      state.successUrl = params.success_url;
      state.params = params;
      // An embedded Checkout has no page of its own: a client secret instead.
      if (params.ui_mode === 'embedded') return { id: SESSION, url: null, client_secret: 'cs_zz_cof_m_secret_x' };
      return { id: SESSION, url: CHECKOUT_URL };
    }
    if (method === 'GET' && path === `/checkout/sessions/${SESSION}`) {
      return {
        id: SESSION, object: 'checkout.session', mode: 'setup', status: 'complete',
        metadata: { ...state.metadata, ...(state.forAppointment ? { appointment_id: state.forAppointment } : {}) },
        setup_intent: {
          id: 'seti_zz_cof_m', status: 'succeeded', metadata: state.metadata,
          payment_method: { id: NEW_PM, card: { brand: 'mastercard', last4: '4444', exp_month: 9, exp_year: 2032 } },
        },
      };
    }
    throw new Error(`unexpected Stripe call ${method} ${path}`);
  });
}

/** A booking held for a card through the survey, with its manage token. */
async function hold(db, tenant, { email, name = 'ZZ Cof Manage', phone, session, hour, days = 12, own = true }) {
  const day = DateTime.now().setZone(tenant.timezone).plus({ days }).set({ hour, minute: 0, second: 0, millisecond: 0 });
  const r = await callRoute(enquiry, '/api/enquiry?salon=synergy', {
    sessionId: session, name, email, phone, complete: true, stylistSlug: SLUG,
    serviceLabel: "Women's cut", services: ["Women's cut"],
    month: day.toFormat('LLLL yyyy'), day: String(day.day), time: day.toFormat('h:mm a'),
  });
  assert.equal(r.body.cardRequired, true, `the booking is held for a card (${JSON.stringify(r.body)})`);
  const { rows: [a] } = await db.query(
    `SELECT id, tenant_id, ref, manage_token, contact_id, hold_until FROM appointments
      WHERE guest_email = $1 ORDER BY created_at DESC LIMIT 1`, [email]);
  // The contact is this session's own, as main's session guard (066) marks
  // it with session_at; this branch's survey does not write session_at yet.
  if (own) {
    await db.query('UPDATE contacts SET session_at = now() WHERE id = $1::uuid AND session_id = $2::text', [a.contact_id, session]);
  }
  return a;
}

/** The client's card on their record, as an earlier visit left it. */
/**
 * The client's card on their record, as an earlier visit left it: kept with
 * the email it was saved under (by default the contact's own; null for a
 * card saved before that was kept).
 */
const saveCardOnContact = (db, contactId, { year = new Date().getUTCFullYear() + 2, email } = {}) => db.query(
  `UPDATE contacts SET card_pm_id = $2, card_brand = 'visa', card_last4 = '4242', card_exp_month = 8,
                       card_exp_year = $3, card_saved_at = now(), card_on_file = true,
                       stripe_customer_id = COALESCE(stripe_customer_id, 'cus_zz_cof_m_saved'),
                       card_email = CASE WHEN $4::boolean THEN $5::text ELSE email END, card_phone = NULL
    WHERE id = $1::uuid`, [contactId, SAVED_PM, year, email !== undefined, email ?? null]);

const row = async (db, id) => (await db.query(
  `SELECT status, hold_until, card_pm_id, card_brand, card_last4, card_source, consent_at, policy,
          to_jsonb(appointments) ->> 'hold_extended_at' AS hold_extended_at
     FROM appointments WHERE id = $1`, [id])).rows[0];
const confirmations = (box, email) => box.mails.filter((m) => [].concat(m.to).includes(email) && /^You are booked in/.test(m.subject)).length;
const codeIn = (mail) => (String(mail.text || mail.html).match(/\b(\d{6})\b/) || [])[1];
const leaks = (body) => ['visa', '4242', 'brand', 'last4', 'expmonth', SAVED_PM].filter((w) => JSON.stringify(body).toLowerCase().includes(w.toLowerCase()));

test('masks say where a code went without saying the address', () => {
  assert.equal(maskEmail('jane.doe@gmail.com'), 'j•••@g•••.com');
  assert.equal(maskEmail('a@mail.example.co.uk'), 'a•••@m•••.uk');
  assert.equal(maskPhone('8135550170'), '•••-0170');
});

test('/api/services says which stylists the policy covers and what a guest agrees to', { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const { tenant, saved } = await setup(db);
  try {
    const on = await callRoute(services, '/api/services?salon=synergy', undefined, 'GET');
    assert.deepEqual(on.body.salon.cardPolicy.stylists, [SLUG]);
    // Each covered stylist's own words, with their own fee (Luis, 2026-12-01).
    assert.match(on.body.salon.cardPolicy.consentBy[SLUG], /\$25 if you miss your appointment or cancel less than 24 hours/);
    // No salon fee (Luis via Chief, 2026-12-02): first available names no
    // amount, the booked stylist's is shown before the card is saved.
    assert.match(on.body.salon.cardPolicy.consentText, /charges your stylist's no-show fee if you miss/);
    assert.doesNotMatch(on.body.salon.cardPolicy.consentText, /\$\d/);

    await db.query('UPDATE stylists SET noshow_fee_cents = 4000 WHERE slug = $1', [SLUG]);
    const own = await callRoute(services, '/api/services?salon=synergy', undefined, 'GET');
    assert.match(own.body.salon.cardPolicy.consentBy[SLUG], /\$40 if you miss your appointment/);

    // $0 or none: not covered at all, so no card is asked for.
    await db.query('UPDATE stylists SET noshow_fee_cents = NULL WHERE slug = $1', [SLUG]);
    const none = await callRoute(services, '/api/services?salon=synergy', undefined, 'GET');
    assert.ok(!none.body.salon.cardPolicy?.stylists.includes(SLUG), 'no fee, no card');
    await db.query('UPDATE stylists SET noshow_fee_cents = 2500 WHERE slug = $1', [SLUG]);

    // Everyone covered: still only chairs with a login are listed.
    const { rows: [nologin] } = await db.query(
      `INSERT INTO stylists (tenant_id, slug, name, active) VALUES ($1, 'zz-cof-m-nologin', 'Zzlogin Nobody', true) RETURNING id`, [tenant.id]);
    await restorePolicy(db, tenant.id, { ...POLICY, stylists: null });
    const all = await callRoute(services, '/api/services?salon=synergy', undefined, 'GET');
    assert.ok(all.body.salon.cardPolicy.stylists.includes(SLUG));
    assert.ok(!all.body.salon.cardPolicy.stylists.includes('zz-cof-m-nologin'), 'no login, no fee');
    await db.query('DELETE FROM stylists WHERE id = $1', [nologin.id]);
    await restorePolicy(db, tenant.id, null);
    const off = await callRoute(services, '/api/services?salon=synergy', undefined, 'GET');
    assert.equal(off.body.salon.cardPolicy, null);
  } finally {
    await restorePolicy(db, tenant.id, saved);
    await cleanup(db);
  }
});

test('Add a new card: a URL on a live hold, the hold extended once, and 409 once released', { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const restoreEnv = quietEnv();
  const state = { calls: [] };
  const { tenant, saved } = await setup(db);
  try {
    stripe(state);
    const a = await hold(db, tenant, { email: 'zz-cof-m1@example.com', phone: '8135550171', session: 'zzcofm01', hour: 9 });

    // Opening the card step gives the guest a fresh hold, once.
    await db.query("UPDATE appointments SET hold_until = now() + interval '5 minutes' WHERE id = $1", [a.id]);
    const opened = await get(a, '&card=choose');
    assert.equal(opened.status, 200);
    assert.equal(opened.body.cardSaved, false);
    assert.equal(opened.body.canUseSavedCard, false, 'no card on file yet');
    const extended = await row(db, a.id);
    assert.ok(new Date(extended.hold_until).getTime() > Date.now() + 34 * 60000, 'extended to the online hold');
    assert.ok(extended.hold_extended_at, 'and marked extended');
    assert.equal(new Date(opened.body.holdUntil).getTime(), new Date(extended.hold_until).getTime());
    assert.match(opened.body.consentText, /\$25/);
    await db.query("UPDATE appointments SET hold_until = now() + interval '5 minutes' WHERE id = $1", [a.id]);
    await get(a, '&card=choose');
    const once = await row(db, a.id);
    assert.ok(new Date(once.hold_until).getTime() < Date.now() + 6 * 60000, 'not extended a second time');

    const r = await post(a, { action: 'card' });
    assert.equal(r.status, 200);
    assert.equal(r.body.url, CHECKOUT_URL);
    assert.match(state.successUrl, /&card=saved&cs=\{CHECKOUT_SESSION_ID\}$/, 'Stripe sends the session back');
    const checkouts = () => state.calls.filter((c) => c.method === 'POST' && c.path === '/checkout/sessions').length;
    const holdAt = async () => new Date((await row(db, a.id)).hold_until).getTime();
    assert.equal(checkouts(), 1);
    const firstHold = await holdAt();
    assert.ok(firstHold > Date.now() + 34 * 60000, 'the first Checkout may lengthen the hold');

    // Asking again while that Checkout is open: the same page, no new one,
    // and the hold does not move.
    const again = await post(a, { action: 'card' });
    assert.equal(again.status, 200);
    assert.equal(again.body.url, CHECKOUT_URL);
    assert.equal(checkouts(), 1, 'no second Checkout');
    assert.equal(await holdAt(), firstHold, 'the hold stays where it was');

    // Once that Checkout has run out a new one is made, and it never pushes
    // the hold later.
    await db.query("UPDATE appointments SET checkout_expires_at = now() - interval '1 minute' WHERE id = $1", [a.id]);
    const later = await post(a, { action: 'card' });
    assert.equal(later.status, 200);
    assert.equal(checkouts(), 2, 'a new Checkout');
    assert.equal(await holdAt(), firstHold, 'and still the same hold');
    // A hold that has run out is not given a new Checkout at all.
    await db.query("UPDATE appointments SET hold_until = now() - interval '1 minute', checkout_expires_at = now() - interval '1 minute' WHERE id = $1", [a.id]);
    const ran = await post(a, { action: 'card' });
    assert.equal(ran.status, 409);
    assert.equal(ran.body.code, 'HOLD_RELEASED');
    assert.equal(checkouts(), 2);
    await db.query("UPDATE appointments SET hold_until = now() + interval '10 minutes' WHERE id = $1", [a.id]);

    await releaseHold(db, a.id, 'no card saved');
    const gone = await post(a, { action: 'card' });
    assert.equal(gone.status, 409);
    assert.equal(gone.body.code, 'HOLD_RELEASED');
  } finally {
    setStripeTransport(null);
    restoreEnv();
    await restorePolicy(db, tenant.id, saved);
    await cleanup(db);
  }
});

test('a failed Checkout gives the time back and tells the guest to call the salon', { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const restoreEnv = quietEnv();
  const state = { calls: [] };
  const { tenant, saved } = await setup(db);
  try {
    stripe(state);
    const a = await hold(db, tenant, { email: 'zz-cof-m2@example.com', phone: '8135550172', session: 'zzcofm02', hour: 10 });
    state.down = true;
    const r = await post(a, { action: 'card' });
    assert.equal(r.status, 503);
    assert.equal(r.body.code, 'card_unavailable');
    assert.equal(r.body.error, CARD_DOWN);
    const after = await row(db, a.id);
    assert.equal(after.status, 'cancelled', 'the time is given back');
  } finally {
    setStripeTransport(null);
    restoreEnv();
    await restorePolicy(db, tenant.id, saved);
    await cleanup(db);
  }
});

test('coming back from Stripe confirms the card from Stripe, only for this appointment', { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const restoreEnv = quietEnv();
  const box = mailbox();
  const state = { calls: [] };
  const { tenant, saved } = await setup(db);
  try {
    stripe(state);
    const email = 'zz-cof-m3@example.com';
    const a = await hold(db, tenant, { email, phone: '8135550173', session: 'zzcofm03', hour: 11 });
    const b = await hold(db, tenant, { email: 'zz-cof-m3b@example.com', phone: '8135550183', session: 'zzcofm03b', hour: 13 });
    assert.equal((await post(a, { action: 'card' })).status, 200);

    // Somebody else's session id on this booking's page confirms nothing.
    const other = await get(b, `&card=saved&cs=${SESSION}`);
    assert.equal(other.status, 200);
    assert.equal(other.body.cardSaved, false);
    assert.ok((await row(db, b.id)).hold_until, 'still held');
    assert.ok((await row(db, a.id)).hold_until, 'and the other booking untouched');

    const back = await get(a, `&card=saved&cs=${SESSION}`);
    assert.equal(back.status, 200);
    assert.equal(back.body.cardSaved, true);
    const after = await row(db, a.id);
    assert.equal(after.hold_until, null);
    assert.equal(after.card_pm_id, NEW_PM);
    assert.equal(after.card_source, 'new');
    assert.equal(confirmations(box, email), 1);
    const { rows: [kept] } = await db.query('SELECT card_email FROM contacts WHERE id = $1', [a.contact_id]);
    assert.equal(kept.card_email, email, 'the card keeps the address it was saved under');
    // Polling again (or the webhook arriving later) changes nothing.
    assert.equal((await get(a, `&card=saved&cs=${SESSION}`)).body.cardSaved, true);
    assert.equal(confirmations(box, email), 1, 'still one confirmation');
  } finally {
    setStripeTransport(null);
    box.restore();
    restoreEnv();
    await restorePolicy(db, tenant.id, saved);
    await cleanup(db);
  }
});

test('a code goes to the address the card was saved under, locks after five wrong tries, and works once', { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const restoreEnv = quietEnv();
  const box = mailbox();
  const state = { calls: [] };
  const { tenant, saved } = await setup(db);
  try {
    stripe(state);
    const typed = 'zz-cof-m4-typed@example.com';
    const record = 'zz-cof-m4@example.com';
    const a = await hold(db, tenant, { email: typed, phone: '8135550174', session: 'zzcofm04', hour: 14 });
    // The card was saved last time under another address.
    await saveCardOnContact(db, a.contact_id, { email: record });

    // Nothing about the card before a code.
    const before = await get(a, '&card=choose');
    assert.equal(before.body.canUseSavedCard, true);
    assert.deepEqual(leaks(before.body), [], 'GET says nothing of the card');
    const early = await post(a, { action: 'card-use' });
    assert.equal(early.status, 403);
    assert.deepEqual(leaks(early.body), []);
    assert.equal((await row(db, a.id)).card_pm_id, null);

    const sent = await post(a, { action: 'card-code' });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.equal(sent.body.channel, 'email');
    assert.equal(sent.body.hint, 'z•••@e•••.com');
    assert.deepEqual(leaks(sent.body), []);
    assert.equal(box.mails.length, 1);
    assert.deepEqual([].concat(box.mails[0].to), [record], 'to the record, never the typed address');
    const code = codeIn(box.mails[0]);
    assert.match(code, /^\d{6}$/);
    const { rows: [stored] } = await db.query('SELECT code_hash FROM card_codes WHERE appointment_id = $1', [a.id]);
    assert.ok(!stored.code_hash.includes(code), 'only a hash is kept');

    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i += 1) {
      const r = await post(a, { action: 'card-verify', code: wrong });
      assert.equal(r.status, 400);
      assert.equal(r.body.error, "That code didn't match.");
      assert.deepEqual(leaks(r.body), []);
    }
    const locked = await post(a, { action: 'card-verify', code });
    assert.equal(locked.status, 400, 'the sixth try is refused even when right');
    assert.deepEqual(leaks(locked.body), []);
    assert.equal((await post(a, { action: 'card-use' })).status, 403, 'and proves nothing');

    // A fresh code works, once.
    assert.equal((await post(a, { action: 'card-code' })).status, 200);
    const fresh = codeIn(box.mails[1]);
    const ok = await post(a, { action: 'card-verify', code: fresh });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body.card, { brand: 'visa', last4: '4242', expMonth: 8, expYear: new Date().getUTCFullYear() + 2 });
    const twice = await post(a, { action: 'card-verify', code: fresh });
    assert.equal(twice.status, 400, 'a code is used once');

    const used = await post(a, { action: 'card-use' });
    assert.equal(used.status, 200, JSON.stringify(used.body));
    assert.equal(used.body.cardSaved, true);
    const after = await row(db, a.id);
    assert.equal(after.card_pm_id, SAVED_PM);
    assert.equal(after.card_brand, 'visa');
    assert.equal(after.card_last4, '4242');
    assert.equal(after.card_source, 'saved_code');
    assert.equal(after.hold_until, null, 'the hold is cleared');
    assert.ok(Date.now() - new Date(after.consent_at) < 60000, 'consent is now');
    assert.equal(after.policy.feeCents, 2500, 'and what it said');
    assert.match(after.policy.consent, /\$25/);
    assert.equal(confirmations(box, typed), 1, 'one confirmation');
    assert.equal((await post(a, { action: 'card-use' })).status, 409, 'nothing more to confirm');
    assert.equal(confirmations(box, typed), 1);

    // Three codes an hour.
    const b = await hold(db, tenant, { email: 'zz-cof-m4b@example.com', phone: '8135550184', session: 'zzcofm04b', hour: 16 });
    await saveCardOnContact(db, b.contact_id);
    for (let i = 0; i < 3; i += 1) assert.equal((await post(b, { action: 'card-code' })).status, 200);
    assert.equal((await post(b, { action: 'card-code' })).status, 429);
  } finally {
    setStripeTransport(null);
    box.restore();
    restoreEnv();
    await restorePolicy(db, tenant.id, saved);
    await cleanup(db);
  }
});

test('sendCardCode and verifyCardCode directly: the record, the hash, and nothing before a match', { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const restoreEnv = quietEnv();
  const box = mailbox();
  const { tenant, saved } = await setup(db);
  try {
    stripe({ calls: [] });
    const a = await hold(db, tenant, { email: 'zz-cof-m5-typed@example.com', phone: '8135550175', session: 'zzcofm05', hour: 15 });
    await saveCardOnContact(db, a.contact_id, { email: 'zz-cof-m5@example.com' });
    const out = await sendCardCode(db, tenant, a);
    assert.deepEqual(out, { channel: 'email', hint: 'z•••@e•••.com' });
    assert.deepEqual([].concat(box.mails[0].to), ['zz-cof-m5@example.com']);
    await assert.rejects(verifyCardCode(db, a, '12345x'), (e) => e.status === 400 && !/visa|4242/.test(e.message));
    const card = await verifyCardCode(db, a, codeIn(box.mails[0]));
    assert.equal(card.last4, '4242');
  } finally {
    setStripeTransport(null);
    box.restore();
    restoreEnv();
    await restorePolicy(db, tenant.id, saved);
    await cleanup(db);
  }
});

test('a signed link shows the card without a code; a tampered or expired one is refused', { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const restoreEnv = quietEnv();
  const box = mailbox();
  const { tenant, saved } = await setup(db);
  try {
    stripe({ calls: [] });
    const email = 'zz-cof-m6@example.com';
    const a = await hold(db, tenant, { email, phone: '8135550176', session: 'zzcofm06', hour: 12 });
    await saveCardOnContact(db, a.contact_id);
    const good = cardLinkToken(a.id, new Date(Date.now() + 3600000), { saved: true });
    const tampered = `${good.slice(0, -2)}${good.endsWith('AA') ? 'BB' : 'AA'}`;
    const expired = cardLinkToken(a.id, new Date(Date.now() - 1000), { saved: true });
    const forOther = cardLinkToken('00000000-0000-4000-8000-000000000000', new Date(Date.now() + 3600000), { saved: true });

    for (const bad of [tampered, expired, forOther]) {
      const r = await get(a, `&c=${encodeURIComponent(bad)}`);
      assert.equal(r.status, 200);
      assert.equal(r.body.linkValid, false);
      assert.deepEqual(leaks(r.body), [], 'no card through a bad link');
      const use = await post(a, { action: 'card-use', c: bad });
      assert.equal(use.status, 403);
      assert.deepEqual(leaks(use.body), []);
    }
    assert.equal((await row(db, a.id)).card_pm_id, null);

    const shown = await get(a, `&c=${encodeURIComponent(good)}`);
    assert.equal(shown.body.linkValid, true);
    assert.deepEqual(shown.body.savedCard, { brand: 'visa', last4: '4242', expMonth: 8, expYear: new Date().getUTCFullYear() + 2 });
    const used = await post(a, { action: 'card-use', c: good });
    assert.equal(used.status, 200, JSON.stringify(used.body));
    const after = await row(db, a.id);
    assert.equal(after.card_source, 'saved_link');
    assert.equal(after.hold_until, null);
    assert.equal(confirmations(box, email), 1);
  } finally {
    setStripeTransport(null);
    box.restore();
    restoreEnv();
    await restorePolicy(db, tenant.id, saved);
    await cleanup(db);
  }
});

test('the late-cancel fee shows 23 hours before and not 25, and cancelling inside it asks first', { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const restoreEnv = quietEnv();
  const box = mailbox();
  const { tenant, saved } = await setup(db);
  try {
    stripe({ calls: [] });
    const a = await hold(db, tenant, { email: 'zz-cof-m7@example.com', phone: '8135550177', session: 'zzcofm07', hour: 17 });
    await saveCardOnContact(db, a.contact_id);
    const link = cardLinkToken(a.id, new Date(Date.now() + 3600000), { saved: true });
    assert.equal((await post(a, { action: 'card-use', c: link })).status, 200);
    const at = async (hours) => db.query(
      `UPDATE appointments SET starts_at = now() + make_interval(hours => $2::int),
              during = tstzrange(now() + make_interval(hours => $2::int),
                                 now() + make_interval(hours => $2::int, mins => duration_min + buffer_min), '[)')
        WHERE id = $1::uuid`, [a.id, hours]);
    await at(25);
    assert.equal((await get(a)).body.lateCancelFeeCents, null);
    await at(23);
    assert.equal((await get(a)).body.lateCancelFeeCents, 2500, "from the appointment's own policy");

    const asked = await callRoute(appointmentRoute, page(a), undefined, 'DELETE');
    assert.equal(asked.status, 409);
    assert.equal(asked.body.code, 'LATE_CANCEL');
    assert.equal(asked.body.feeCents, 2500);
    assert.equal((await row(db, a.id)).status, 'booked', 'not cancelled until the guest has seen the fee');
    const done = await callRoute(appointmentRoute, page(a, '&late=ok'), undefined, 'DELETE');
    assert.equal(done.status, 200);
    assert.equal((await row(db, a.id)).status, 'cancelled');
    const { rows: fees } = await db.query('SELECT kind, amount_cents, flagged_via FROM fee_charges WHERE appointment_id = $1::uuid', [a.id]);
    assert.deepEqual(fees, [{ kind: 'late_cancel', amount_cents: 2500, flagged_via: 'guest' }], 'the fee the guest accepted goes to review');
  } finally {
    setStripeTransport(null);
    box.restore();
    restoreEnv();
    await restorePolicy(db, tenant.id, saved);
    await cleanup(db);
  }
});

test("a stranger who books with a client's phone and their own email never gets the client's code or card", { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const restoreEnv = quietEnv();
  const box = mailbox();
  const { tenant, saved } = await setup(db);
  try {
    stripe({ calls: [] });
    const victim = 'zz-cof-m8-victim@example.com';
    const stranger = 'zz-cof-m8-stranger@example.com';
    const phone = '8135550178';
    const { rows: [v] } = await db.query(
      `INSERT INTO contacts (tenant_id, name, email, phone, source, status, card_pm_id, card_brand, card_last4,
                             card_exp_month, card_exp_year, card_saved_at, card_on_file, card_email, stripe_customer_id)
       VALUES ($1, 'ZZ Cof Victim', $2, $3, 'test', 'new', $4, 'visa', '4242', 8, $5, now(), true, $2, 'cus_zz_cof_m_victim')
       RETURNING id`,
      [tenant.id, victim, phone, SAVED_PM, new Date().getUTCFullYear() + 2]);

    // Another session books with the client's phone and an email of its own,
    // through the real survey handler.
    const a = await hold(db, tenant, { email: stranger, name: 'ZZ Cof Stranger', phone, session: 'zzcofm08', hour: 10, own: false });
    assert.equal(a.contact_id, v.id, 'matched to the client by phone, so this is the case that matters');

    const sent = await post(a, { action: 'card-code' });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.equal(sent.body.hint, 'z•••@e•••.com');
    assert.equal(box.mails.length, 1);
    assert.deepEqual([].concat(box.mails[0].to), [victim], 'the code goes where the card was saved');
    assert.ok(!box.mails.some((m) => [].concat(m.to).includes(stranger)), 'never to the typed address');

    const use = await post(a, { action: 'card-use' });
    assert.equal(use.status, 403, 'no card without the client\'s code');
    assert.deepEqual(leaks(use.body), []);
    const guess = await post(a, { action: 'card-verify', code: codeIn(box.mails[0]) === '000000' ? '111111' : '000000' });
    assert.equal(guess.status, 400);
    assert.equal((await post(a, { action: 'card-use' })).status, 403);
    assert.equal((await row(db, a.id)).card_pm_id, null, "the client's card is not attached");
  } finally {
    setStripeTransport(null);
    box.restore();
    restoreEnv();
    await restorePolicy(db, tenant.id, saved);
    await cleanup(db);
  }
});

test('a card with nowhere kept to send a code is not offered for reuse', { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const restoreEnv = quietEnv();
  const box = mailbox();
  const { tenant, saved } = await setup(db);
  try {
    stripe({ calls: [] });
    const a = await hold(db, tenant, { email: 'zz-cof-m9@example.com', phone: '8135550179', session: 'zzcofm09', hour: 11 });
    // Saved before the card kept its own address.
    await saveCardOnContact(db, a.contact_id, { email: null });
    const link = cardLinkToken(a.id, new Date(Date.now() + 3600000), { saved: true });
    const r = await get(a, `&card=choose&c=${encodeURIComponent(link)}`);
    assert.equal(r.body.canUseSavedCard, false);
    assert.equal(r.body.savedCard, undefined);
    assert.equal((await post(a, { action: 'card-code' })).status, 409);
    assert.equal(box.mails.length, 0);
    const use = await post(a, { action: 'card-use', c: link });
    assert.equal(use.status, 409);
    assert.equal(use.body.code, 'NO_SAVED_CARD');
    assert.equal((await row(db, a.id)).card_pm_id, null);
  } finally {
    setStripeTransport(null);
    box.restore();
    restoreEnv();
    await restorePolicy(db, tenant.id, saved);
    await cleanup(db);
  }
});

test('with a link that has run out, the card on file still works with a code', { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const restoreEnv = quietEnv();
  const box = mailbox();
  const { tenant, saved } = await setup(db);
  try {
    stripe({ calls: [] });
    const email = 'zz-cof-m10@example.com';
    const a = await hold(db, tenant, { email, phone: '8135550180', session: 'zzcofm10', hour: 12 });
    await saveCardOnContact(db, a.contact_id);
    const expired = cardLinkToken(a.id, new Date(Date.now() - 1000), { saved: true });
    const r = await get(a, `&card=choose&c=${encodeURIComponent(expired)}`);
    assert.equal(r.body.linkValid, false);
    assert.equal(r.body.canUseSavedCard, true);
    // The page sends the link only when the server called it good, so the
    // code is what proves it here.
    assert.equal((await post(a, { action: 'card-code' })).status, 200);
    assert.equal((await post(a, { action: 'card-verify', code: codeIn(box.mails[0]) })).status, 200);
    const used = await post(a, { action: 'card-use' });
    assert.equal(used.status, 200, JSON.stringify(used.body));
    assert.equal((await row(db, a.id)).card_source, 'saved_code');
    assert.equal(confirmations(box, email), 1);
  } finally {
    setStripeTransport(null);
    box.restore();
    restoreEnv();
    await restorePolicy(db, tenant.id, saved);
    await cleanup(db);
  }
});

/** The survey's request, through the real handler, for a stranger at some hour twelve days out. */
async function surveyAs(tenant, { email, name, phone, session, hour }) {
  const day = DateTime.now().setZone(tenant.timezone).plus({ days: 12 }).set({ hour, minute: 0, second: 0, millisecond: 0 });
  return callRoute(enquiry, '/api/enquiry?salon=synergy', {
    sessionId: session, name, email, phone, complete: true, stylistSlug: SLUG,
    serviceLabel: "Women's cut", services: ["Women's cut"],
    month: day.toFormat('LLLL yyyy'), day: String(day.day), time: day.toFormat('h:mm a'),
  });
}
const cardRecord = async (db, contactId) => (await db.query(
  'SELECT email, card_email, card_phone, card_pm_id, card_saved_at FROM contacts WHERE id = $1', [contactId])).rows[0];

test("a stranger typing the client's phone while the client is at Stripe does not change where the card's codes go", { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const restoreEnv = quietEnv();
  const box = mailbox();
  const state = { calls: [] };
  const { tenant, saved } = await setup(db);
  try {
    stripe(state);
    const victim = 'zz-cof-m11@example.com';
    const stranger = 'zz-cof-m11-stranger@example.com';
    const phone = '8135550181';
    const a = await hold(db, tenant, { email: victim, name: 'ZZ Cof Eleven', phone, session: 'zzcofm11', hour: 9 });
    assert.equal((await post(a, { action: 'card' })).status, 200, 'the client is sent to Stripe');

    // Before the client finishes, somebody else's survey types their phone.
    await surveyAs(tenant, { email: stranger, name: 'ZZ Cof Stranger', phone, session: 'zzcofm11x', hour: 15 });
    // The session guard (066): a match by phone alone changes nothing on the
    // client's record, neither its address nor its session.
    const guarded = await db.query('SELECT email, session_id FROM contacts WHERE id = $1::uuid', [a.contact_id]);
    assert.equal(guarded.rows[0].email, victim, 'a phone match does not change the address');
    assert.equal(guarded.rows[0].session_id, 'zzcofm11', 'nor the session');
    // The address can still change another way (the desk edits it): the card
    // must still go with the booking's own address, never the record's.
    await db.query('UPDATE contacts SET email = $2 WHERE id = $1::uuid', [a.contact_id, stranger]);

    // The client comes back from Stripe: their card is kept with their own booking's address.
    assert.equal((await get(a, `&card=saved&cs=${SESSION}`)).body.cardSaved, true);
    const kept = await cardRecord(db, a.contact_id);
    assert.equal(kept.card_pm_id, NEW_PM);
    assert.equal(kept.card_email, victim, "the booking's own address, never the typed one");
    assert.equal(kept.card_phone, phone);

    // A later booking under that contact, by the stranger again: the code goes to the client.
    await db.query("UPDATE appointments SET status = 'cancelled', cancelled_at = now() WHERE id = $1", [a.id]);
    const b = await hold(db, tenant, { email: stranger, name: 'ZZ Cof Stranger', phone, session: 'zzcofm11y', hour: 16, own: false });
    assert.equal(b.contact_id, a.contact_id, 'matched to the client by phone');
    box.mails.length = 0;
    const sent = await post(b, { action: 'card-code' });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.deepEqual(box.mails.map((m) => [].concat(m.to)[0]), [victim]);
    assert.equal((await post(b, { action: 'card-use' })).status, 403);
  } finally {
    setStripeTransport(null);
    box.restore();
    restoreEnv();
    await restorePolicy(db, tenant.id, saved);
    await cleanup(db);
  }
});

test("a released hold's card is kept once: a repeat confirm or a return to the page rewrites nothing", { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const restoreEnv = quietEnv();
  const box = mailbox();
  const state = { calls: [] };
  const { tenant, saved } = await setup(db);
  try {
    stripe(state);
    const email = 'zz-cof-m12@example.com';
    const stranger = 'zz-cof-m12-stranger@example.com';
    const a = await hold(db, tenant, { email, phone: '8135550182', session: 'zzcofm12', hour: 10 });
    assert.equal((await post(a, { action: 'card' })).status, 200);
    await releaseHold(db, a.id, 'no card saved');

    assert.equal(await confirmCheckoutSession(db, tenant, SESSION), 'released');
    const first = await cardRecord(db, a.contact_id);
    assert.equal(first.card_pm_id, NEW_PM, 'the card is kept on the client');
    assert.equal(first.card_email, email);

    // The contact's address changes, and even the booking's (to prove the
    // repeats write nothing at all, not merely the same thing again).
    await db.query('UPDATE contacts SET email = $2 WHERE id = $1', [a.contact_id, stranger]);
    await db.query('UPDATE appointments SET guest_email = $2 WHERE id = $1', [a.id, stranger]);

    assert.equal(await confirmCheckoutSession(db, tenant, SESSION), 'released', "Stripe's second event");
    const back = await get(a, `&card=saved&cs=${SESSION}`);
    assert.equal(back.status, 200);
    assert.equal(back.body.cardSaved, false);
    await get(a, `&card=saved&cs=${SESSION}`);
    const after = await cardRecord(db, a.contact_id);
    assert.equal(after.card_email, email, 'still where the card was saved');
    assert.equal(after.card_phone, first.card_phone);
    assert.equal(new Date(after.card_saved_at).getTime(), new Date(first.card_saved_at).getTime(), 'not saved again');
  } finally {
    setStripeTransport(null);
    box.restore();
    restoreEnv();
    await restorePolicy(db, tenant.id, saved);
    await cleanup(db);
  }
});

test('the card form inside the booking popup: an embedded Checkout, confirmed as the page is', { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const restoreEnv = quietEnv();
  const savedPk = process.env.STRIPE_PUBLISHABLE_KEY;
  const savedSk = process.env.STRIPE_SECRET_KEY;
  const box = mailbox();
  const state = { calls: [] };
  const { tenant, saved } = await setup(db);
  try {
    stripe(state);
    const email = 'zz-cof-m9@example.com';
    const a = await hold(db, tenant, { email, phone: '8135550179', session: 'zzcofm09', hour: 15 });
    const checkouts = () => state.calls.filter((c) => c.method === 'POST' && c.path === '/checkout/sessions').length;

    // No publishable key: the popup is told to use the page instead, and the
    // time stays held for it.
    delete process.env.STRIPE_PUBLISHABLE_KEY;
    const off = await post(a, { action: 'card-inline' });
    assert.equal(off.status, 409);
    assert.equal(off.body.code, 'INLINE_OFF');
    assert.equal(checkouts(), 0, 'no Checkout made');
    assert.ok((await row(db, a.id)).hold_until, 'still held');

    // A live publishable key beside a test secret key (or the other way
    // round) would load a form that cannot finish: refused the same way.
    process.env.STRIPE_SECRET_KEY = 'sk_test_zz';
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_live_zz';
    assert.equal((await post(a, { action: 'card-inline' })).body.code, 'INLINE_OFF');
    process.env.STRIPE_PUBLISHABLE_KEY = 'not-a-key';
    assert.equal((await post(a, { action: 'card-inline' })).body.code, 'INLINE_OFF');
    assert.equal(checkouts(), 0);

    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_zz';
    const r = await post(a, { action: 'card-inline' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body, { clientSecret: 'cs_zz_cof_m_secret_x', sessionId: SESSION, publishableKey: 'pk_test_zz' });
    assert.equal(state.params.ui_mode, 'embedded');
    assert.equal(state.params.redirect_on_completion, 'never', 'the popup stays open; nothing redirects');
    assert.equal(state.params.success_url, undefined);
    assert.equal(state.params.cancel_url, undefined);
    assert.equal(state.params.mode, 'setup', 'a card saved, nothing charged');
    assert.match(state.params.custom_text.submit.message, /\$25/, 'the fee beside the button');
    assert.equal(state.metadata.appointment_id, a.id);
    const held = await row(db, a.id);
    assert.ok(held.consent_at, 'consent recorded as for the page');
    assert.ok(new Date(held.hold_until).getTime() > Date.now() + 30 * 60000, 'the hold outlives the form');

    // A released hold gets no form.
    const b = await hold(db, tenant, { email: 'zz-cof-m9b@example.com', phone: '8135550189', session: 'zzcofm09b', hour: 16 });
    await releaseHold(db, b.id, 'no card saved');
    const gone = await post(b, { action: 'card-inline' });
    assert.equal(gone.status, 409);
    assert.equal(gone.body.code, 'HOLD_RELEASED');

    // Finished in the popup: the same return the page uses confirms it from Stripe.
    const back = await get(a, `&card=saved&cs=${SESSION}`);
    assert.equal(back.body.cardSaved, true);
    const after = await row(db, a.id);
    assert.equal(after.hold_until, null);
    assert.equal(after.card_pm_id, NEW_PM);
    assert.equal(confirmations(box, email), 1, 'the confirmation email goes once');

    // Stripe down: the time is given back and the guest is told to call.
    const c = await hold(db, tenant, { email: 'zz-cof-m9c@example.com', phone: '8135550199', session: 'zzcofm09c', hour: 17 });
    state.down = true;
    const down = await post(c, { action: 'card-inline' });
    assert.equal(down.status, 503);
    assert.equal(down.body.code, 'card_unavailable');
    assert.equal((await row(db, c.id)).status, 'cancelled');
  } finally {
    setStripeTransport(null);
    if (savedPk === undefined) delete process.env.STRIPE_PUBLISHABLE_KEY; else process.env.STRIPE_PUBLISHABLE_KEY = savedPk;
    if (savedSk === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = savedSk;
    box.restore();
    restoreEnv();
    await restorePolicy(db, tenant.id, saved);
    await cleanup(db);
  }
});
