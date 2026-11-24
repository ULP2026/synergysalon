/**
 * Bookings for a stylist the no-show policy covers are held until a card is
 * saved (card on file), through the real /api/enquiry handler and a stand-in
 * Stripe (never the network). A ZZ stylist is the only one the policy covers,
 * so nothing here touches the salon's own stylists. Rows are named zz-cof- and
 * removed before and after; the policy the salon had is put back.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { DateTime } from 'luxon';

import { availableSlots } from '../api/_lib/availability.js';
import { releaseExpiredHolds, savedCardFor } from '../api/_lib/card-hold.js';
import { pool } from '../api/_lib/db.js';
import { ensureSchema } from '../api/_lib/ensure-schema.js';
import { setGoogleReaderForTests } from '../api/_lib/google-busy.js';
import { StripeError, setStripeTransport } from '../api/_lib/stripe.js';
import enquiry from '../api/enquiry.js';

const skip = process.env.DATABASE_URL ? false : 'DATABASE_URL is not set';
const SLUG = 'zz-cof-a';
const POLICY = { on: true, feeCents: 2500, windowHours: 24, graceMin: 20, stylists: [SLUG], version: 1 };
const CHECKOUT_URL = 'https://checkout.stripe.test/c/pay/cs_zz_cof';

function call(body) {
  return new Promise((resolve) => {
    const out = {
      statusCode: 200, headers: {},
      status(c) { this.statusCode = c; return this; },
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; return this; },
      end(text) { resolve({ status: this.statusCode, body: text ? JSON.parse(text) : null }); },
    };
    enquiry({ method: 'POST', url: '/api/enquiry?salon=synergy', headers: { host: 'localhost', origin: 'http://localhost' }, body }, out);
  });
}

async function cleanup(db) {
  await db.query("DELETE FROM message_sends WHERE to_email LIKE 'zz-cof-%'");
  await db.query("DELETE FROM appointments WHERE guest_email LIKE 'zz-cof-%'");
  await db.query("DELETE FROM contacts WHERE email LIKE 'zz-cof-%'");
  await db.query("DELETE FROM stylists WHERE slug LIKE 'zz-cof-%'");
  await db.query("DELETE FROM staff_users WHERE email LIKE 'zz-cof-%'");
}

/** The ZZ stylist: Google connected (stood in), every day 9 to 5, offers every service. */
async function setup(db) {
  await ensureSchema();
  const { rows: [t] } = await db.query(
    "SELECT id, slug, name, timezone, to_jsonb(tenants) -> 'noshow_policy' AS noshow_policy FROM tenants WHERE slug = 'synergy'",
  );
  const { rows: [u] } = await db.query(
    `INSERT INTO staff_users (tenant_id, email, password_hash, name, role, onboarded_at, google_ics)
     VALUES ($1, 'zz-cof-a@example.com', 'x', 'ZZ Cof A', 'stylist', now(), 'x') RETURNING id`, [t.id]);
  const { rows: [s] } = await db.query(
    `INSERT INTO stylists (tenant_id, slug, name, staff_user_id, active, service_details)
     VALUES ($1, $2, 'ZZ Cof A', $3, true, '{"lunch": false}'::jsonb) RETURNING id`, [t.id, SLUG, u.id]);
  await db.query(
    `INSERT INTO stylist_services (stylist_id, service_id)
     SELECT $1, id FROM services WHERE tenant_id = $2 AND active ON CONFLICT DO NOTHING`, [s.id, t.id]);
  for (let d = 0; d <= 6; d += 1) {
    await db.query("INSERT INTO stylist_hours (stylist_id, weekday, starts_at, ends_at) VALUES ($1, $2, '09:00', '17:00')", [s.id, d]);
  }
  setGoogleReaderForTests(async () => []);
  return { tenant: t, stylistId: s.id };
}

const setPolicy = (db, tenantId, p) => db.query('UPDATE tenants SET noshow_policy = $2::jsonb WHERE id = $1::uuid',
  [tenantId, p ? JSON.stringify(p) : null]);

/** The survey's request for a time on a day twelve days out. */
function survey({ email, name = 'ZZ Cof Guest', phone = '8135550190', session, hour, complete = true, tenant }) {
  const day = DateTime.now().setZone(tenant.timezone).plus({ days: 12 }).set({ hour, minute: 0, second: 0, millisecond: 0 });
  return { day, body: {
    sessionId: session, name, email, phone, complete, stylistSlug: SLUG,
    serviceLabel: "Women's cut", services: ["Women's cut"],
    month: day.toFormat('LLLL yyyy'), day: String(day.day), time: day.toFormat('h:mm a'),
  } };
}

/** A stand-in Stripe that records every call. */
function stripe(calls) {
  setStripeTransport(async (method, path, params, headers) => {
    calls.push({ method, path, params, headers });
    if (path === '/customers') return { id: 'cus_zz_cof' };
    if (path === '/checkout/sessions') return { id: 'cs_zz_cof', url: CHECKOUT_URL };
    throw new Error(`unexpected Stripe call ${method} ${path}`);
  });
}

/** Every email the app tries to send is kept here instead. */
function mailbox() {
  const mails = [];
  const saved = { key: process.env.RESEND_API_KEY, client: globalThis.__synergyResend };
  process.env.RESEND_API_KEY = 're_test';
  globalThis.__synergyResend = { emails: { send: async (m) => { mails.push(m); return { error: null }; } } };
  return { mails, restore() {
    if (saved.key === undefined) delete process.env.RESEND_API_KEY; else process.env.RESEND_API_KEY = saved.key;
    globalThis.__synergyResend = saved.client;
  } };
}

const appt = async (db, email) => (await db.query(
  `SELECT id, ref, status, hold_until, card_pm_id, card_source, checkout_session_id, consent_at, policy, notes, starts_at
     FROM appointments WHERE guest_email = $1 ORDER BY created_at DESC LIMIT 1`, [email])).rows[0];

test('a booking under the policy is held, sends no confirmation, and replies with the card step', { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const box = mailbox();
  const calls = [];
  const { tenant } = await setup(db);
  try {
    await setPolicy(db, tenant.id, POLICY);
    stripe(calls);
    const { body } = survey({ email: 'zz-cof-held@example.com', session: 'zzcofsession01', hour: 10, tenant });
    const r = await call(body);
    assert.equal(r.status, 200);
    assert.equal(r.body.cardRequired, true);
    assert.equal(r.body.cardUrl, CHECKOUT_URL);
    assert.ok(r.body.ref, 'the time is held under a reference');

    const a = await appt(db, 'zz-cof-held@example.com');
    assert.equal(a.status, 'booked', 'a hold is an ordinary booked row, so the constraint protects it');
    const mins = (new Date(a.hold_until) - Date.now()) / 60000;
    assert.ok(mins > 33 && mins < 40, `held for about 35 minutes, was ${mins}`);
    assert.equal(a.card_pm_id, null);
    assert.equal(a.checkout_session_id, 'cs_zz_cof');
    assert.ok(a.consent_at, 'the moment the policy was shown is kept');
    assert.equal(a.policy.feeCents, 2500, 'and what it said');
    assert.equal(box.mails.filter((m) => JSON.stringify(m).includes('zz-cof-held')).length, 0, 'no confirmation yet');

    const session = calls.find((c) => c.path === '/checkout/sessions');
    assert.match(session.params.success_url, /\/appointment\?ref=.+&t=.+&card=saved$/);
    assert.match(session.params.cancel_url, /&card=cancelled$/);
    assert.match(session.params.custom_text.submit.message, /\$25/);
    assert.match(session.headers['Idempotency-Key'], new RegExp(`^cs-${a.id}-`));
    assert.ok(calls.some((c) => c.path === '/customers'), 'the Stripe customer is made once');
    const { rows: [c] } = await db.query("SELECT stripe_customer_id FROM contacts WHERE email = 'zz-cof-held@example.com'");
    assert.equal(c.stripe_customer_id, 'cus_zz_cof');
  } finally {
    setStripeTransport(null);
    box.restore();
    await setPolicy(db, tenant.id, tenant.noshow_policy);
    await cleanup(db);
  }
});

test('a returning client with a saved card is sent to the manage page, and learns nothing about the card', { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const calls = [];
  const { tenant } = await setup(db);
  try {
    await setPolicy(db, tenant.id, POLICY);
    stripe(calls);
    const nextYear = new Date().getUTCFullYear() + 2;
    await db.query(
      `INSERT INTO contacts (tenant_id, name, email, phone, source, status, card_pm_id, card_brand, card_last4,
                             card_exp_month, card_exp_year, card_saved_at)
       VALUES ($1, 'ZZ Cof Back', 'zz-cof-back@example.com', '8135550191', 'test', 'new', 'pm_zz_cof', 'visa', '4242', 12, $2, now())`,
      [tenant.id, nextYear]);
    const { body } = survey({ email: 'zz-cof-back@example.com', name: 'ZZ Cof Back', phone: '8135550191', session: 'zzcofsession02', hour: 11, tenant });
    const r = await call(body);
    assert.equal(r.body.cardRequired, true);
    assert.match(r.body.cardUrl, /\/appointment\?ref=.+&t=.+&card=choose$/);
    const text = JSON.stringify(r.body).toLowerCase();
    for (const leak of ['visa', '4242', 'brand', 'last4', 'hascard', 'has_card', 'card=saved', 'pm_zz']) {
      assert.ok(!text.includes(leak), `the reply does not say "${leak}"`);
    }
    assert.ok(!calls.some((c) => c.path === '/checkout/sessions'), 'no Checkout is made for a card already saved');
    const a = await appt(db, 'zz-cof-back@example.com');
    assert.ok(a.hold_until, 'still held until the card is confirmed');
    assert.equal(a.card_pm_id, null, 'choosing the card is a later step');
  } finally {
    setStripeTransport(null);
    await setPolicy(db, tenant.id, tenant.noshow_policy);
    await cleanup(db);
  }
});

test('the same email with a different name does not inherit the saved card', { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const calls = [];
  const { tenant } = await setup(db);
  try {
    await setPolicy(db, tenant.id, POLICY);
    stripe(calls);
    await db.query(
      `INSERT INTO contacts (tenant_id, name, email, phone, source, status, card_pm_id, card_brand, card_last4,
                             card_exp_month, card_exp_year, card_saved_at)
       VALUES ($1, 'ZZ Cof Owner', 'zz-cof-shared@example.com', '8135550192', 'test', 'new', 'pm_zz_cof', 'visa', '4242', 12, $2, now())`,
      [tenant.id, new Date().getUTCFullYear() + 2]);
    const { body } = survey({ email: 'zz-cof-shared@example.com', name: 'ZZ Cof Someone Else', phone: '8135550193', session: 'zzcofsession03', hour: 12, tenant });
    const r = await call(body);
    assert.ok(r.body.ref);
    const a = await appt(db, 'zz-cof-shared@example.com');
    assert.equal(a.card_pm_id, null, 'the appointment carries no card');
    assert.equal(a.card_source, null);
  } finally {
    setStripeTransport(null);
    await setPolicy(db, tenant.id, tenant.noshow_policy);
    await cleanup(db);
  }
});

test('with no policy a booking is confirmed at once, as before', { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const box = mailbox();
  const { tenant } = await setup(db);
  try {
    await setPolicy(db, tenant.id, null);
    const { body } = survey({ email: 'zz-cof-plain@example.com', session: 'zzcofsession04', hour: 13, tenant });
    const r = await call(body);
    assert.equal(r.body.cardRequired, false);
    assert.equal(r.body.cardUrl, undefined);
    assert.ok(r.body.ref);
    const a = await appt(db, 'zz-cof-plain@example.com');
    assert.equal(a.hold_until, null);
    assert.equal(box.mails.filter((m) => JSON.stringify(m).includes('zz-cof-plain')).length, 1, 'the confirmation went');
  } finally {
    box.restore();
    await setPolicy(db, tenant.id, tenant.noshow_policy);
    await cleanup(db);
  }
});

test('an expired hold is cancelled, and the time is offered again', { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const calls = [];
  const { tenant } = await setup(db);
  try {
    await setPolicy(db, tenant.id, POLICY);
    stripe(calls);
    const { body, day } = survey({ email: 'zz-cof-expire@example.com', session: 'zzcofsession05', hour: 14, tenant });
    assert.ok((await call(body)).body.ref);
    const offered = async () => {
      const { days } = await availableSlots(db, tenant, {
        serviceSlug: 'womens-cut', stylistSlug: SLUG, google: true, minLeadMin: 0,
        fromDate: day.toISODate(), toDate: day.toISODate(),
      });
      return days.flatMap((d) => d.slots).some((s) => DateTime.fromISO(s.start).toMillis() === day.toMillis());
    };
    assert.equal(await offered(), false, 'while it is held, the time is not offered');

    await db.query("UPDATE appointments SET hold_until = now() - interval '1 minute' WHERE guest_email = 'zz-cof-expire@example.com'");
    assert.equal(await releaseExpiredHolds(db, tenant.id), 1);
    const a = await appt(db, 'zz-cof-expire@example.com');
    assert.equal(a.status, 'cancelled');
    assert.match(a.notes, /Released: no card saved/);
    assert.equal(await offered(), true, 'then the time is offered again');
  } finally {
    setStripeTransport(null);
    await setPolicy(db, tenant.id, tenant.noshow_policy);
    await cleanup(db);
  }
});

test('availableSlots itself releases an expired hold', { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const calls = [];
  const { tenant } = await setup(db);
  try {
    await setPolicy(db, tenant.id, POLICY);
    stripe(calls);
    const { body, day } = survey({ email: 'zz-cof-sweep@example.com', session: 'zzcofsession06', hour: 15, tenant });
    assert.ok((await call(body)).body.ref);
    await db.query("UPDATE appointments SET hold_until = now() - interval '1 minute' WHERE guest_email = 'zz-cof-sweep@example.com'");
    const { days } = await availableSlots(db, tenant, {
      serviceSlug: 'womens-cut', stylistSlug: SLUG, google: true, minLeadMin: 0,
      fromDate: day.toISODate(), toDate: day.toISODate(),
    });
    assert.ok(days.flatMap((d) => d.slots).some((s) => DateTime.fromISO(s.start).toMillis() === day.toMillis()));
    assert.equal((await appt(db, 'zz-cof-sweep@example.com')).status, 'cancelled');
  } finally {
    setStripeTransport(null);
    await setPolicy(db, tenant.id, tenant.noshow_policy);
    await cleanup(db);
  }
});

test('a hold with its card saved is not released', { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const calls = [];
  const { tenant } = await setup(db);
  try {
    await setPolicy(db, tenant.id, POLICY);
    stripe(calls);
    const { body } = survey({ email: 'zz-cof-kept@example.com', session: 'zzcofsession07', hour: 16, tenant });
    assert.ok((await call(body)).body.ref);
    // A saved card clears the hold; an old stamp with no hold is never released.
    await db.query("UPDATE appointments SET hold_until = NULL WHERE guest_email = 'zz-cof-kept@example.com'");
    assert.equal(await releaseExpiredHolds(db, tenant.id), 0);
    assert.equal((await appt(db, 'zz-cof-kept@example.com')).status, 'booked');
  } finally {
    setStripeTransport(null);
    await setPolicy(db, tenant.id, tenant.noshow_policy);
    await cleanup(db);
  }
});

test('Stripe not set up: the guest is told to call, and nothing is held', { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const savedKey = process.env.STRIPE_SECRET_KEY;
  delete process.env.STRIPE_SECRET_KEY;
  setStripeTransport(null);
  const { tenant } = await setup(db);
  try {
    await setPolicy(db, tenant.id, POLICY);
    const { body } = survey({ email: 'zz-cof-nostripe@example.com', session: 'zzcofsession08', hour: 10, tenant });
    const r = await call(body);
    assert.equal(r.status, 200);
    assert.equal(r.body.bookingError, 'card_unavailable');
    assert.equal(r.body.ref, null);
    const { rows } = await db.query(
      "SELECT 1 FROM appointments WHERE guest_email = 'zz-cof-nostripe@example.com' AND status = 'booked'");
    assert.equal(rows.length, 0, 'no active appointment is left');
  } finally {
    if (savedKey !== undefined) process.env.STRIPE_SECRET_KEY = savedKey;
    await setPolicy(db, tenant.id, tenant.noshow_policy);
    await cleanup(db);
  }
});

test('Stripe refusing the Checkout gives the held time back', { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const { tenant } = await setup(db);
  try {
    await setPolicy(db, tenant.id, POLICY);
    setStripeTransport(async () => { throw new StripeError('Stripe is down.', { status: 500 }); });
    const { body } = survey({ email: 'zz-cof-down@example.com', session: 'zzcofsession09', hour: 11, tenant });
    // While typing the booking is held; Book Me Now! is where Stripe is asked.
    const typing = await call({ ...body, complete: false });
    assert.equal(typing.body.cardRequired, true);
    assert.equal(typing.body.cardUrl, undefined, 'Stripe is not asked on every keystroke');
    const r = await call(body);
    assert.equal(r.body.bookingError, 'card_unavailable');
    assert.equal(r.body.ref, null);
    const a = await appt(db, 'zz-cof-down@example.com');
    assert.equal(a.status, 'cancelled');
  } finally {
    setStripeTransport(null);
    await setPolicy(db, tenant.id, tenant.noshow_policy);
    await cleanup(db);
  }
});

test('savedCardFor: none, valid, and expired this month or before', { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const { tenant } = await setup(db);
  try {
    const { rows: [c] } = await db.query(
      `INSERT INTO contacts (tenant_id, name, email, source, status)
       VALUES ($1, 'ZZ Cof Card', 'zz-cof-card@example.com', 'test', 'new') RETURNING id`, [tenant.id]);
    assert.equal(await savedCardFor(db, c.id), null, 'no card saved');
    const set = (m, y) => db.query(
      `UPDATE contacts SET card_pm_id = 'pm_zz', card_brand = 'visa', card_last4 = '4242',
              card_exp_month = $2::int, card_exp_year = $3::int WHERE id = $1::uuid`, [c.id, m, y]);
    const now = new Date(Date.UTC(2026, 10, 24));
    await set(11, 2026);
    assert.deepEqual(await savedCardFor(db, c.id, now), { brand: 'visa', last4: '4242', expMonth: 11, expYear: 2026 }, 'good through the month printed');
    await set(10, 2026);
    assert.equal(await savedCardFor(db, c.id, now), null, 'last month is expired');
    await set(12, 2025);
    assert.equal(await savedCardFor(db, c.id, now), null, 'last year is expired');
  } finally {
    await cleanup(db);
  }
});
