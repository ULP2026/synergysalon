/**
 * A card saved at online booking when the stylist's no-show policy is off
 * (RJ, 2026-12-17: ask every time, "but it's optional"). The visit is booked
 * before the form opens and stays booked whatever becomes of it; a card saved
 * there is for paying at the salon, and no no-show or late-cancel fee can ever
 * ride on it, because no policy was shown or agreed to. Through the real
 * /api/enquiry and /api/appointment handlers with a stand-in Stripe. Rows are
 * named zz-offer- and removed before and after.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { DateTime } from 'luxon';

import { takeTurnsWithCardFixtures } from './card-fixtures-lock.js';

import { confirmCheckoutSession, lateCancelFeeCents } from '../api/_lib/card-hold.js';
import { pool } from '../api/_lib/db.js';
import { ensureSchema } from '../api/_lib/ensure-schema.js';
import { agreedPolicy, ticketPayment } from '../api/_lib/fees.js';
import { setGoogleReaderForTests } from '../api/_lib/google-busy.js';
import { StripeError, setStripeTransport } from '../api/_lib/stripe.js';
import appointmentRoute from '../api/appointment.js';
import enquiry from '../api/enquiry.js';

const skip = process.env.DATABASE_URL ? false : 'DATABASE_URL is not set';
takeTurnsWithCardFixtures();
const OFF = 'zz-offer-off';
const ON = 'zz-offer-on';
const SESSION = 'cs_zz_offer';
const PM = 'pm_zz_offer';
const ENV = ['RESEND_API_KEY', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET',
  'TOKEN_KEY', 'STRIPE_WEBHOOK_SECRET', 'STRIPE_SECRET_KEY', 'STRIPE_PUBLISHABLE_KEY', 'TICKET_CHECKOUT', 'SAVED_CARD_CHECKOUT'];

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
const post = (a, body) => callRoute(appointmentRoute, page(a), body, 'POST');

async function cleanup(db) {
  const mine = "(SELECT id FROM appointments WHERE guest_email LIKE 'zz-offer-%')";
  await db.query("DELETE FROM message_sends WHERE to_email LIKE 'zz-offer-%'");
  await db.query(`DELETE FROM fee_charges WHERE appointment_id IN ${mine}`);
  await db.query("DELETE FROM appointments WHERE guest_email LIKE 'zz-offer-%'");
  await db.query("DELETE FROM contacts WHERE email LIKE 'zz-offer-%'");
  await db.query("DELETE FROM stylist_hours WHERE stylist_id IN (SELECT id FROM stylists WHERE slug LIKE 'zz-offer-%')");
  await db.query("DELETE FROM stylist_services WHERE stylist_id IN (SELECT id FROM stylists WHERE slug LIKE 'zz-offer-%')");
  await db.query("DELETE FROM stylists WHERE slug LIKE 'zz-offer-%'");
  await db.query("DELETE FROM staff_users WHERE email LIKE 'zz-offer-%'");
}

async function chair(db, tenantId, slug, on) {
  const { rows: [u] } = await db.query(
    `INSERT INTO staff_users (tenant_id, email, password_hash, name, role, onboarded_at, google_ics)
     VALUES ($1, $2, 'x', $3, 'stylist', now(), 'x') RETURNING id`, [tenantId, `${slug}@example.com`, `ZZ ${slug}`]);
  const { rows: [s] } = await db.query(
    `INSERT INTO stylists (tenant_id, slug, name, staff_user_id, active, service_details, noshow_fee_cents, noshow)
     VALUES ($1, $2, $3, $4, true, '{"lunch": false}'::jsonb, 2500, $5::jsonb) RETURNING id`,
    [tenantId, slug, `ZZ ${slug}`, u.id, JSON.stringify({ on, windowHours: 24, graceMin: 20, version: 1 })]);
  await db.query(
    `INSERT INTO stylist_services (stylist_id, service_id)
     SELECT $1, id FROM services WHERE tenant_id = $2 AND active ON CONFLICT DO NOTHING`, [s.id, tenantId]);
  for (let d = 0; d <= 6; d += 1) {
    await db.query("INSERT INTO stylist_hours (stylist_id, weekday, starts_at, ends_at) VALUES ($1, $2, '07:00', '21:00')", [s.id, d]);
  }
}

/** The salon, its two chairs, the switches on, a stand-in Stripe and mailbox; run, then put back. */
async function salon(run) {
  const db = pool();
  await ensureSchema();
  await cleanup(db);
  const env = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  for (const k of ENV) delete process.env[k];
  Object.assign(process.env, {
    RESEND_API_KEY: 're_test_zz', STRIPE_SECRET_KEY: 'sk_test_zz', STRIPE_PUBLISHABLE_KEY: 'pk_test_zz',
    TICKET_CHECKOUT: 'on', SAVED_CARD_CHECKOUT: 'on',
  });
  const mails = [];
  const resend = globalThis.__synergyResend;
  globalThis.__synergyResend = { emails: { send: async (m) => { mails.push(m); return { data: { id: 'zz' }, error: null }; } } };
  const state = { calls: [], metadata: null, params: null, down: false };
  setStripeTransport(async (method, path, params) => {
    state.calls.push(`${method} ${path}`);
    if (state.down) throw new StripeError('Stripe is having a moment', { status: 500 });
    if (path === '/customers') return { id: 'cus_zz_offer' };
    if (method === 'POST' && path === '/checkout/sessions') {
      state.metadata = params.metadata;
      state.params = params;
      return { id: SESSION, url: null, client_secret: 'cs_zz_offer_secret' };
    }
    if (method === 'GET' && path === `/checkout/sessions/${SESSION}`) {
      return {
        id: SESSION, mode: 'setup', status: 'complete', customer: 'cus_zz_offer', metadata: state.metadata,
        setup_intent: {
          id: 'seti_zz_offer', status: 'succeeded', metadata: state.metadata,
          payment_method: { id: PM, card: { brand: 'visa', last4: '4242', exp_month: 9, exp_year: 2032 } },
        },
      };
    }
    throw new Error(`unexpected Stripe call ${method} ${path}`);
  });
  setGoogleReaderForTests(async () => []);
  const { rows: [tenant] } = await db.query("SELECT * FROM tenants WHERE slug = 'synergy'");
  try {
    await chair(db, tenant.id, OFF, false);
    await chair(db, tenant.id, ON, true);
    await run({ db, tenant, state, mails });
  } finally {
    setStripeTransport(null);
    setGoogleReaderForTests(null);
    globalThis.__synergyResend = resend;
    for (const [k, v] of Object.entries(env)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    await cleanup(db);
  }
}

async function book(db, tenant, { n, hour, stylist = OFF, complete = true, email = `zz-offer-${n}@example.com`, phone = `81355502${n}`, session = `zzoffer${n}` }) {
  const day = DateTime.now().setZone(tenant.timezone).plus({ days: 13 }).set({ hour, minute: 0, second: 0, millisecond: 0 });
  const { body } = await callRoute(enquiry, '/api/enquiry?salon=synergy', {
    sessionId: session, name: `ZZ Offer ${n}`, email, phone, complete, stylistSlug: stylist,
    serviceLabel: "Women's cut", services: ["Women's cut"],
    month: day.toFormat('LLLL yyyy'), day: String(day.day), time: day.toFormat('h:mm a'),
  });
  return { body, a: body.ref ? await row(db, body.ref) : null };
}
const row = async (db, ref) => (await db.query(
  `SELECT id, ref, manage_token, contact_id, status, hold_until, card_pm_id, card_brand, card_last4, card_customer_id,
          consent_at, policy, starts_at, updated_at FROM appointments WHERE ref = $1`, [ref])).rows[0];
const contact = async (db, id) => (await db.query(
  'SELECT card_pm_id, card_last4, stripe_customer_id FROM contacts WHERE id = $1', [id])).rows[0];
const sent = (mails, email) => mails.filter((m) => [].concat(m.to).includes(email)).length;

test('with the policy off the visit is booked at once and the form is offered, only on Book Me Now!', { skip }, async () => {
  await salon(async ({ db, tenant, mails }) => {
    const typing = await book(db, tenant, { n: '01', hour: 9, complete: false });
    assert.ok(typing.body.ref, 'booked as they typed, as ever');
    assert.equal(typing.body.cardOfferUrl, undefined, 'nothing is offered before Book Me Now!');

    const { body, a } = await book(db, tenant, { n: '01', hour: 9 });
    assert.equal(body.ref, typing.body.ref);
    assert.equal(body.cardRequired, false);
    assert.equal(body.cardUrl, undefined, 'a page cached from before follows cardUrl, so it must not be there');
    const url = new URL(body.cardOfferUrl, 'http://localhost');
    assert.equal(url.searchParams.get('ref'), a.ref);
    assert.equal(url.searchParams.get('t'), a.manage_token);
    assert.equal(a.status, 'booked');
    assert.equal(a.hold_until, null, 'not held for it');
    assert.equal(sent(mails, 'zz-offer-01@example.com'), 1, 'the confirmation has gone already');
  });
});

test('a card saved there is for paying at the salon and can never carry a fee', { skip }, async () => {
  await salon(async ({ db, tenant, state, mails }) => {
    const { a } = await book(db, tenant, { n: '02', hour: 10 });
    const r = await post(a, { action: 'card-offer' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body, { clientSecret: 'cs_zz_offer_secret', sessionId: SESSION, publishableKey: 'pk_test_zz' });
    assert.equal(state.params.mode, 'setup', 'saved, not charged');
    assert.equal(state.params.ui_mode, 'embedded');
    const words = state.params.custom_text.submit.message;
    assert.match(words, /not charged now/);
    assert.ok(!/\$|no-show|cancel/i.test(words), `no fee is mentioned: ${words}`);
    const open = await row(db, a.ref);
    assert.equal(open.policy, null);
    assert.equal(open.consent_at, null);
    assert.equal(open.hold_until, null, 'opening the form holds nothing');

    const back = await get(a, `&card=saved&cs=${SESSION}`);
    assert.equal(back.body.cardSaved, true);
    const after = await row(db, a.ref);
    assert.equal(after.status, 'booked');
    assert.equal(after.card_pm_id, PM);
    assert.equal(after.card_last4, '4242');
    assert.equal(after.card_customer_id, 'cus_zz_offer', 'Checkout charges a card under its own customer');
    assert.equal(after.policy, null, 'no policy was agreed to');
    assert.equal(agreedPolicy(after), null, 'so a no-show owes nothing');
    assert.equal(lateCancelFeeCents(after, new Date(new Date(after.starts_at).getTime() - 3600000)), null, 'nor a late cancel');
    assert.equal(ticketPayment(after, null).status, 'card_saved');
    const c = await contact(db, a.contact_id);
    assert.equal(c.card_pm_id, PM, 'their own record, made by this session, keeps it too');
    assert.equal(c.stripe_customer_id, 'cus_zz_offer');

    // Stripe's webhook for the same card, later: nothing again.
    assert.equal(await confirmCheckoutSession(db, tenant, SESSION), 'ignored');
    assert.equal(sent(mails, 'zz-offer-02@example.com'), 1, 'one confirmation, sent when they booked');
    const again = await post(a, { action: 'card-offer' });
    assert.equal(again.status, 409, 'not asked for twice');
    const { body } = await book(db, tenant, { n: '02', hour: 10 });
    assert.equal(body.cardOfferUrl, undefined);
  });
});

test('the webhook alone keeps it, when the guest closes the page first', { skip }, async () => {
  await salon(async ({ db, tenant }) => {
    const { a } = await book(db, tenant, { n: '03', hour: 11 });
    await post(a, { action: 'card-offer' });
    assert.equal(await confirmCheckoutSession(db, tenant, SESSION), 'saved');
    assert.equal((await row(db, a.ref)).card_pm_id, PM);
  });
});

test('a visit cancelled meanwhile stays cancelled and takes no card', { skip }, async () => {
  await salon(async ({ db, tenant, mails }) => {
    const { a } = await book(db, tenant, { n: '04', hour: 12 });
    await post(a, { action: 'card-offer' });
    await db.query("UPDATE appointments SET status = 'cancelled' WHERE id = $1", [a.id]);
    const before = mails.length;
    assert.equal(await confirmCheckoutSession(db, tenant, SESSION), 'ignored');
    const after = await row(db, a.ref);
    assert.equal(after.status, 'cancelled');
    assert.equal(after.card_pm_id, null);
    assert.equal((await contact(db, a.contact_id)).card_pm_id, null);
    assert.equal(mails.length, before, 'no "your held time was released" for a visit that was never held');
    assert.equal((await post(a, { action: 'card-offer' })).status, 409);
  });
});

test("somebody who typed a client's email keeps the card on their visit alone", { skip }, async () => {
  await salon(async ({ db, tenant }) => {
    const { rows: [c] } = await db.query(
      `INSERT INTO contacts (tenant_id, name, email, phone, source) VALUES ($1, 'ZZ Offer Client', 'zz-offer-05@example.com', '8135550205', 'ZZ') RETURNING id`,
      [tenant.id]);
    const { a } = await book(db, tenant, { n: '05', hour: 13, session: 'zzofferstranger' });
    assert.equal(a.contact_id, c.id, 'matched by the email');
    await post(a, { action: 'card-offer' });
    await get(a, `&card=saved&cs=${SESSION}`);
    assert.equal((await row(db, a.ref)).card_pm_id, PM);
    const after = await contact(db, c.id);
    assert.equal(after.card_pm_id, null, "the client's record is untouched");
    assert.equal(after.stripe_customer_id, null);
  });
});

test('a stylist whose policy is on still needs the card, and is never made optional', { skip }, async () => {
  await salon(async ({ db, tenant }) => {
    const { body, a } = await book(db, tenant, { n: '06', hour: 14, stylist: ON });
    assert.equal(body.cardRequired, true);
    assert.ok(body.cardUrl);
    assert.equal(body.cardOfferUrl, undefined);
    assert.ok(a.hold_until);
    const r = await post(a, { action: 'card-offer' });
    assert.equal(r.status, 409);
    const after = await row(db, a.ref);
    assert.ok(after.hold_until, 'still held');
    assert.equal(after.card_pm_id, null);
  });
});

test('not offered where a saved card could not be used, and the visit is booked all the same', { skip }, async () => {
  await salon(async ({ db, tenant, state }) => {
    let hour = 15;
    for (const [k, v] of [['SAVED_CARD_CHECKOUT', 'off'], ['TICKET_CHECKOUT', 'off'], ['STRIPE_PUBLISHABLE_KEY', '']]) {
      const was = process.env[k];
      process.env[k] = v;
      const { body, a } = await book(db, tenant, { n: String(hour), hour });
      assert.ok(body.ref, `${k}: booked`);
      assert.equal(body.cardOfferUrl, undefined, `${k}: not offered`);
      assert.equal((await post(a, { action: 'card-offer' })).status, 409, `${k}: nor by asking`);
      process.env[k] = was;
      hour += 1;
    }
    assert.ok(!state.calls.includes('POST /checkout/sessions'));
  });
});

test('Stripe down: the form is not there and the visit still stands', { skip }, async () => {
  await salon(async ({ db, tenant, state }) => {
    const { a } = await book(db, tenant, { n: '19', hour: 18 });
    state.down = true;
    const r = await post(a, { action: 'card-offer' });
    assert.equal(r.status, 503);
    assert.notEqual(r.body.code, 'card_unavailable', 'that one tells the guest they are not booked');
    const after = await row(db, a.ref);
    assert.equal(after.status, 'booked');
  });
});
