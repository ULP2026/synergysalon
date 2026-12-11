/**
 * Card on file at the desk and with Karen: a booking with a stylist the
 * no-show policy covers waits for a card, whoever makes it.
 *
 *   - The desk (/api/staff/book) says how the card comes in: the client's
 *     card on file read back with them ('saved'), or a link ('link', a 23
 *     hour hold). Without either nothing is booked.
 *   - The ticket (/api/staff/appointment) does the same for a held visit.
 *   - Karen by text holds the time and sends the link; a YES never confirms.
 *   - A link that shows the saved card goes only where that card was saved;
 *     any other link only adds a new card.
 *
 * Driven through the real handlers with a stand-in Stripe, Resend, Twilio
 * (a fetch that never leaves) and Claude, so nothing leaves the machine. A ZZ
 * stylist is the only one the policy covers. Rows are named zz-cof-d / ZZ Cof
 * D and removed before and after; the salon's policy and Karen's number are
 * put back.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { DateTime } from 'luxon';

import { takeTurnsWithCardFixtures } from './card-fixtures-lock.js';

import { createSession } from '../api/_lib/auth.js';
import { cardLinkToken, readCardLink } from '../api/_lib/card-codes.js';
import { pool } from '../api/_lib/db.js';
import { ensureSchema } from '../api/_lib/ensure-schema.js';
import { setGoogleReaderForTests } from '../api/_lib/google-busy.js';
import { karenReply } from '../api/_lib/karen-sms.js';
import { toGsm } from '../api/_lib/sms-length.js';
import { setStripeTransport } from '../api/_lib/stripe.js';
import { tenantForUser } from '../api/_lib/tenant.js';
import appointmentRoute from '../api/appointment.js';
import ticketRoute from '../api/staff/_routes/appointment.js';
import bookRoute from '../api/staff/_routes/book.js';
import moneyRoute from '../api/staff/_routes/money.js';
import profileRoute from '../api/staff/_routes/profile.js';
import { listStandalone } from '../api/_lib/roster.js';

const skip = process.env.DATABASE_URL ? false : 'DATABASE_URL is not set';
takeTurnsWithCardFixtures();

const SLUG = 'zz-cof-d';          // covered by the policy
const OTHER = 'zz-cof-dn';        // not covered
const POLICY = { on: true, windowHours: 24, graceMin: 20, stylists: [SLUG], version: 1 };
const SAVED_PM = 'pm_zz_cof_desk';
const STYLIST_PHONE = '8135550191';
const KAREN_NUMBER = '+18135550190';
const SENDERS = ['RESEND_API_KEY', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET', 'TOKEN_KEY', 'STRIPE_WEBHOOK_SECRET', 'SESSION_SECRET', 'ANTHROPIC_API_KEY'];
const PHONES = ['8135550191', '8135550193', '8135550194', '8135550195', '8135550196'];

/** Clears every key that could reach a real provider, and puts them back. */
function quietEnv() {
  const saved = Object.fromEntries(SENDERS.map((k) => [k, process.env[k]]));
  for (const k of SENDERS) delete process.env[k];
  // Signs the card links; a test value, never a real one.
  process.env.SESSION_SECRET = 'zz-cof-desk-link-secret';
  return () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  };
}

/** Every email the app tries to send is kept here; the client is a stand-in. */
function mailbox() {
  const mails = [];
  const savedClient = globalThis.__synergyResend;
  process.env.RESEND_API_KEY = 're_test_zz';
  globalThis.__synergyResend = { emails: { send: async (m) => { mails.push(m); return { data: { id: 'zz' }, error: null }; } } };
  return { mails, restore() { globalThis.__synergyResend = savedClient; } };
}

/** Texts go to a fetch that never leaves the machine; anything else it is asked for fails the test. */
function textbox() {
  const texts = [];
  const savedFetch = globalThis.fetch;
  process.env.TWILIO_ACCOUNT_SID = 'AC_zz_test';
  process.env.TWILIO_AUTH_TOKEN = 'zz_test_token';
  globalThis.fetch = async (u, init) => {
    if (!String(u).startsWith('https://api.twilio.com/')) throw new Error(`unexpected fetch ${u}`);
    const p = new URLSearchParams(String(init.body));
    texts.push({ to: p.get('To'), from: p.get('From'), body: p.get('Body') });
    return { ok: true, json: async () => ({ sid: 'SM_zz' }) };
  };
  return {
    texts,
    restore() {
      globalThis.fetch = savedFetch;
      delete process.env.TWILIO_ACCOUNT_SID;
      delete process.env.TWILIO_AUTH_TOKEN;
    },
  };
}

/** Stripe is "set up" for the hold, and any call to it fails the test: nothing here needs one. */
const noStripe = () => setStripeTransport(async (method, path) => { throw new Error(`unexpected Stripe call ${method} ${path}`); });

function callRoute(route, url, body, method = 'POST', cookie = '') {
  return new Promise((resolve) => {
    const out = {
      statusCode: 200, headers: {},
      status(c) { this.statusCode = c; return this; },
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; return this; },
      end(text) { resolve({ status: this.statusCode, body: text ? JSON.parse(text) : null }); },
    };
    route({ method, url, headers: { cookie, host: 'localhost', origin: 'http://localhost' }, body }, out);
  });
}

async function cleanup(db) {
  const zzContacts = "SELECT id FROM contacts WHERE email LIKE 'zz-cof-d%' OR name LIKE 'ZZ Cof D%'";
  const zzStylists = "SELECT id FROM stylists WHERE slug IN ('zz-cof-d', 'zz-cof-dn', 'zz-cof-dl')";
  const zzUsers = "SELECT id FROM staff_users WHERE email LIKE 'zz-cof-d%'";
  await db.query(`DELETE FROM card_codes WHERE contact_id IN (${zzContacts})
                     OR appointment_id IN (SELECT id FROM appointments WHERE stylist_id IN (${zzStylists}))`);
  await db.query(`DELETE FROM client_texts WHERE contact_id IN (${zzContacts})`);
  await db.query("DELETE FROM message_sends WHERE to_email LIKE 'zz-cof-d%'");
  await db.query(`DELETE FROM appointments WHERE guest_email LIKE 'zz-cof-d%' OR stylist_id IN (${zzStylists})`);
  await db.query(`DELETE FROM contacts WHERE id IN (${zzContacts})`);
  await db.query('DELETE FROM karen_threads WHERE phone = ANY($1::text[])', [PHONES]);
  await db.query(`DELETE FROM karen_messages WHERE user_id IN (${zzUsers})`);
  await db.query(`DELETE FROM stylist_hours WHERE stylist_id IN (${zzStylists})`);
  await db.query(`DELETE FROM stylist_services WHERE stylist_id IN (${zzStylists})`);
  await db.query(`DELETE FROM stylists WHERE id IN (${zzStylists})`);
  await db.query(`DELETE FROM staff_sessions WHERE user_id IN (${zzUsers})`);
  await db.query("DELETE FROM staff_users WHERE email LIKE 'zz-cof-d%'");
}

async function chair(db, t, { slug, email, name, phone = '' }) {
  const { rows: [u] } = await db.query(
    `INSERT INTO staff_users (tenant_id, email, password_hash, name, role, onboarded_at, google_ics, phone)
     VALUES ($1, $2, 'x', $3, 'stylist', now(), 'x', $4) RETURNING *`, [t.id, email, name, phone]);
  const { rows: [s] } = await db.query(
    `INSERT INTO stylists (tenant_id, slug, name, staff_user_id, active, service_details, noshow_fee_cents)
     VALUES ($1, $2, $3, $4, true, '{"lunch": false}'::jsonb, 2500) RETURNING id`, [t.id, slug, name, u.id]);
  await db.query(
    `INSERT INTO stylist_services (stylist_id, service_id)
     SELECT $1, id FROM services WHERE tenant_id = $2 AND active ON CONFLICT DO NOTHING`, [s.id, t.id]);
  for (let d = 0; d <= 6; d += 1) {
    await db.query("INSERT INTO stylist_hours (stylist_id, weekday, starts_at, ends_at) VALUES ($1, $2, '07:00', '21:00')", [s.id, d]);
  }
  return { user: u, stylistId: s.id };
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
            to_jsonb(tenants) ->> 'karen_phone' AS karen_phone
       FROM tenants WHERE slug = 'synergy'`,
  );
  const { rows: [owner] } = await db.query(
    `INSERT INTO staff_users (tenant_id, email, password_hash, name, role, onboarded_at)
     VALUES ($1, 'zz-cof-d-owner@example.com', 'x', 'ZZ Cof D Owner', 'owner', now()) RETURNING *`, [t.id]);
  const mine = await chair(db, t, { slug: SLUG, email: 'zz-cof-d@example.com', name: 'ZZ Cof D', phone: STYLIST_PHONE });
  const other = await chair(db, t, { slug: OTHER, email: 'zz-cof-dn@example.com', name: 'ZZ Cof Dn' });
  await db.query('UPDATE tenants SET noshow_policy = $2::jsonb WHERE id = $1::uuid', [t.id, JSON.stringify(POLICY)]);
  setGoogleReaderForTests(async () => []);
  return {
    t, owner, mine, other,
    ownerCookie: await sessionFor(owner),
    otherCookie: await sessionFor(other.user),
    savedPolicy: t.noshow_policy,
    savedKaren: t.karen_phone,
  };
}

async function restore(db, f) {
  await db.query('UPDATE tenants SET noshow_policy = $2::jsonb WHERE id = $1::uuid',
    [f.t.id, f.savedPolicy ? JSON.stringify(f.savedPolicy) : null]);
  await db.query('UPDATE tenants SET karen_phone = $2 WHERE id = $1::uuid', [f.t.id, f.savedKaren ?? null]);
}

/** A client, optionally with a card on file saved under `cardEmail` / `cardPhone`. */
async function client(db, t, { email, name = 'ZZ Cof D Client', phone = '', card = false, cardEmail = null, cardPhone = null, consentPhone = null }) {
  const year = new Date().getUTCFullYear() + 2;
  const { rows: [c] } = await db.query(
    `INSERT INTO contacts (tenant_id, name, email, phone, source, status)
     VALUES ($1, $2, $3, $4, 'test', 'booked') RETURNING id`, [t.id, name, email, phone]);
  if (card) {
    await db.query(
      `UPDATE contacts SET card_pm_id = $2, card_brand = 'visa', card_last4 = '4242', card_exp_month = 8,
              card_exp_year = $3, card_saved_at = now(), card_on_file = true, card_email = $4, card_phone = $5,
              stripe_customer_id = 'cus_zz_cof_d_saved'
        WHERE id = $1::uuid`, [c.id, SAVED_PM, year, cardEmail, cardPhone]);
  }
  if (consentPhone) {
    await db.query(
      `UPDATE contacts SET sms_consent_at = now(), sms_consent_source = 'Website opt-in form',
              sms_consent_phone = $2, sms_ok = true WHERE id = $1::uuid`, [c.id, consentPhone]);
  }
  return c.id;
}

const at = (t, hour, days = 12) => DateTime.now().setZone(t.timezone).plus({ days })
  .set({ hour, minute: 0, second: 0, millisecond: 0 });

const desk = (f, body, cookie = f.ownerCookie) => callRoute(bookRoute, '/api/staff/book', body, 'POST', cookie);
const ticket = (f, body, cookie = f.ownerCookie) => callRoute(ticketRoute, '/api/staff/appointment', body, 'POST', cookie);

const byRef = async (db, ref) => (await db.query(
  `SELECT id, ref, manage_token, status, hold_until, card_pm_id, card_source, card_confirmed_by, consent_at, policy, card_customer_id,
          EXTRACT(EPOCH FROM (hold_until - now())) / 60 AS hold_min
     FROM appointments WHERE ref = $1`, [ref])).rows[0];
const confirmations = (box) => box.mails.filter((m) => /^You are booked in/.test(m.subject));
const linkMails = (box) => box.mails.filter((m) => /^Confirm your card/.test(m.subject));
const tokenIn = (text) => {
  const m = String(text).match(/[?&]c=([^&\s"<]+)/);
  return m ? decodeURIComponent(m[1]) : null;
};
const mailText = (m) => `${m.text || ''}\n${m.html || ''}`;
const manage = (a, extra = '') => `/api/appointment?salon=synergy&ref=${a.ref}&t=${encodeURIComponent(a.manage_token)}${extra}`;
const leaks = (body) => ['visa', '4242', 'last4', SAVED_PM].filter((w) => JSON.stringify(body).toLowerCase().includes(w.toLowerCase()));

/** A stand-in for the Anthropic client: each call is answered by `script`. */
function fakeClaude(script) {
  const calls = [];
  return {
    calls,
    messages: {
      async create(params) {
        calls.push(JSON.parse(JSON.stringify(params)));
        return script(params, calls.length);
      },
    },
  };
}
const say = (text) => ({ stop_reason: 'end_turn', content: [{ type: 'text', text }] });
const use = (name, input) => ({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id: `tu_${name}`, name, input }] });
const lastResult = (params) => {
  const last = params.messages[params.messages.length - 1];
  const block = Array.isArray(last.content) ? last.content.find((b) => b.type === 'tool_result') : null;
  return block ? JSON.parse(block.content) : null;
};
const never = fakeClaude(() => { throw new Error('a plain yes must not reach the model'); });

/** The model finds a time with the covered stylist on `day` and proposes it; `extra` is the rest of propose_booking. */
function proposer(day, extra = {}) {
  const seen = {};
  const ai = fakeClaude((params, n) => {
    if (n === 1) return use('find_times', { service: 'womens-cut', stylist: SLUG, from_date: day, to_date: day });
    if (n === 2) {
      seen.start = lastResult(params).times[0].start;
      return use('propose_booking', { service: 'womens-cut', stylist: SLUG, start: seen.start, ...extra });
    }
    seen.proposal = lastResult(params);
    return say('Shall I book that? Reply YES or NO.');
  });
  return { ai, seen };
}

test('a card link says what it may do, and the scope cannot be changed in the address', () => {
  const restoreEnv = quietEnv();
  try {
    const id = '00000000-0000-4000-8000-0000000000d1';
    const exp = new Date(Date.now() + 3600000);
    assert.throws(() => cardLinkToken(id, exp), /must say whether/);
    const saved = cardLinkToken(id, exp, { saved: true });
    const fresh = cardLinkToken(id, exp, { saved: false });
    assert.deepEqual(readCardLink(saved, id), { saved: true });
    assert.deepEqual(readCardLink(fresh, id), { saved: false });
    assert.equal(readCardLink(fresh.replace('.new.', '.saved.'), id), null, 'widening the scope breaks the link');
    const [e, , mac] = saved.split('.');
    assert.equal(readCardLink(`${e}.${mac}`, id), null, 'a link without a scope is no link');
    assert.equal(readCardLink(cardLinkToken(id, new Date(Date.now() - 1000), { saved: false }), id), null);
  } finally {
    restoreEnv();
  }
});

test('the desk: a covered stylist needs a card; one who is not covered books as today', { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const restoreEnv = quietEnv();
  const box = mailbox();
  const f = await setup(db);
  try {
    noStripe();
    const none = await desk(f, {
      name: 'ZZ Cof D None', email: 'zz-cof-d-none@example.com', phone: '8135550192',
      service: 'womens-cut', stylist: SLUG, start: at(f.t, 10).toISO(),
    });
    assert.equal(none.status, 400, JSON.stringify(none.body));
    assert.equal(none.body.error, 'This stylist needs a card on file.');
    const { rows: nothing } = await db.query("SELECT 1 FROM appointments WHERE guest_email = 'zz-cof-d-none@example.com'");
    assert.equal(nothing.length, 0, 'nothing booked');

    const plain = await desk(f, {
      name: 'ZZ Cof D Plain', email: 'zz-cof-d-plain@example.com', phone: '8135550192',
      service: 'womens-cut', stylist: OTHER, start: at(f.t, 11).toISO(),
    });
    assert.equal(plain.status, 201, JSON.stringify(plain.body));
    assert.equal(plain.body.cardRequired, undefined);
    const a = await byRef(db, plain.body.ref);
    assert.equal(a.status, 'booked');
    assert.equal(a.hold_until, null);
    assert.equal(confirmations(box).length, 1);
    assert.equal(linkMails(box).length, 0);
  } finally {
    setStripeTransport(null);
    box.restore();
    restoreEnv();
    await restore(db, f);
    await cleanup(db);
  }
});

test("the desk: 'saved' needs the last 4 read back, a card it may use, and confirms at once", { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const restoreEnv = quietEnv();
  const box = mailbox();
  const f = await setup(db);
  try {
    noStripe();
    const withCard = await client(db, f.t, { email: 'zz-cof-d1@example.com', card: true, cardEmail: 'zz-cof-d1@example.com' });
    // A card saved before it kept where it was saved: nowhere to prove it is theirs.
    const nowhere = await client(db, f.t, { email: 'zz-cof-d2@example.com', name: 'ZZ Cof D Nowhere', card: true });
    const base = { service: 'womens-cut', stylist: SLUG, card: 'saved' };

    const unconfirmed = await desk(f, { ...base, contact: withCard, start: at(f.t, 10).toISO() });
    assert.equal(unconfirmed.status, 400);
    assert.equal(unconfirmed.body.code, 'CARD_NOT_CONFIRMED');

    const refused = await desk(f, { ...base, contact: nowhere, cardConfirmed: true, policyVersion: 1, policyFee: 2500, start: at(f.t, 10).toISO() });
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.code, 'NO_SAVED_CARD');
    assert.match(refused.body.error, /card link/);
    const { rows: rolledBack } = await db.query('SELECT 1 FROM appointments WHERE contact_id = $1', [nowhere]);
    assert.equal(rolledBack.length, 0, 'the booking went with the refusal');

    // The fee and window the desk read out must be what is stored.
    const unshown = await desk(f, { ...base, contact: withCard, cardConfirmed: true, start: at(f.t, 12).toISO() });
    assert.equal(unshown.status, 400);
    assert.equal(unshown.body.code, 'POLICY_NOT_SHOWN');
    const ok = await desk(f, { ...base, contact: withCard, cardConfirmed: true, policyVersion: 1, policyFee: 2500, start: at(f.t, 12).toISO() });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.equal(ok.body.cardSaved, true);
    const a = await byRef(db, ok.body.ref);
    assert.equal(a.status, 'booked');
    assert.equal(a.hold_until, null);
    assert.equal(a.card_pm_id, SAVED_PM);
    assert.equal(a.card_source, 'saved_desk');
    assert.equal(a.card_confirmed_by, f.owner.id);
    assert.equal(a.card_customer_id, 'cus_zz_cof_d_saved', 'the customer the card is under goes on the visit');
    assert.ok(a.consent_at);
    assert.equal(a.policy.feeCents, 2500);
    assert.equal(confirmations(box).length, 1, 'exactly one confirmation');
    assert.equal(linkMails(box).length, 0);
  } finally {
    setStripeTransport(null);
    box.restore();
    restoreEnv();
    await restore(db, f);
    await cleanup(db);
  }
});

test("the desk: 'link' holds 23 hours and emails one link that only adds a new card", { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const restoreEnv = quietEnv();
  const box = mailbox();
  const f = await setup(db);
  try {
    noStripe();
    const r = await desk(f, {
      name: 'ZZ Cof D Link', email: 'zz-cof-d3@example.com', phone: '8135550192',
      service: 'womens-cut', stylist: SLUG, start: at(f.t, 13).toISO(), card: 'link',
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.cardRequired, true);
    assert.deepEqual(r.body.cardLink, { saved: false, channel: 'email', hint: 'z•••@e•••.com', sent: true });
    assert.equal(JSON.stringify(r.body).includes('c='), false, 'the desk is never handed the link');
    const a = await byRef(db, r.body.ref);
    assert.equal(a.status, 'booked');
    assert.equal(a.card_pm_id, null);
    assert.ok(Math.abs(a.hold_min - 1380) < 2, `held 23 hours (${a.hold_min} min)`);
    const { rows: [sentAt] } = await db.query(
      'SELECT card_link_sent_at > now() - interval \'1 minute\' AS just FROM appointments WHERE ref = $1', [r.body.ref]);
    assert.equal(sentAt.just, true, 'the link sent at booking is recorded, for the resend wait');

    const links = linkMails(box);
    assert.equal(box.mails.length, 1, 'one email, and no confirmation yet');
    assert.deepEqual([].concat(links[0].to), ['zz-cof-d3@example.com']);
    const token = tokenIn(mailText(links[0]));
    assert.deepEqual(readCardLink(token, a.id), { saved: false });
    assert.match(mailText(links[0]), /card=choose/);
  } finally {
    setStripeTransport(null);
    box.restore();
    restoreEnv();
    await restore(db, f);
    await cleanup(db);
  }
});

test('a link that shows the saved card goes only where it was saved; one that does not never reveals it', { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const restoreEnv = quietEnv();
  const box = mailbox();
  const f = await setup(db);
  try {
    noStripe();
    const cardHome = 'zz-cof-d4-card@example.com';
    const typed = 'zz-cof-d4-typed@example.com';
    const c = await client(db, f.t, { email: cardHome, card: true, cardEmail: cardHome });
    // The desk types another address for this booking.
    const r = await desk(f, {
      contact: c, email: typed, service: 'womens-cut', stylist: SLUG, start: at(f.t, 14).toISO(), card: 'link',
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.cardLink.saved, true);
    assert.equal(r.body.cardLink.sent, true);
    const a = await byRef(db, r.body.ref);
    assert.equal(box.mails.length, 1);
    assert.deepEqual([].concat(box.mails[0].to), [cardHome], 'to where the card was saved');
    assert.ok(!box.mails.some((m) => [].concat(m.to).includes(typed)), 'never to the typed address');
    const token = tokenIn(mailText(box.mails[0]));
    assert.deepEqual(readCardLink(token, a.id), { saved: true });

    const shown = await callRoute(appointmentRoute, manage(a, `&card=choose&c=${encodeURIComponent(token)}`), undefined, 'GET');
    assert.equal(shown.body.linkScope, 'saved');
    assert.equal(shown.body.savedCard.last4, '4242');

    // A link that only adds a new card, on the same booking.
    const fresh = cardLinkToken(a.id, a.hold_until, { saved: false });
    const page = await callRoute(appointmentRoute, manage(a, `&card=choose&c=${encodeURIComponent(fresh)}`), undefined, 'GET');
    assert.equal(page.status, 200);
    assert.equal(page.body.linkValid, true);
    assert.equal(page.body.linkScope, 'new');
    assert.equal(page.body.canUseSavedCard, false);
    assert.deepEqual(leaks(page.body), [], 'no card through a new-card link');
    const use = await callRoute(appointmentRoute, manage(a), { action: 'card-use', c: fresh });
    assert.equal(use.status, 403);
    assert.equal(use.body.code, 'LINK_NEW_ONLY');
    assert.deepEqual(leaks(use.body), []);
    assert.equal((await byRef(db, a.ref)).card_pm_id, null);
  } finally {
    setStripeTransport(null);
    box.restore();
    restoreEnv();
    await restore(db, f);
    await cleanup(db);
  }
});

test('the desk: with no email the link is texted, only to a phone with consent on record', { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const restoreEnv = quietEnv();
  const box = mailbox();
  const sms = textbox();
  const f = await setup(db);
  try {
    noStripe();
    await db.query('UPDATE tenants SET karen_phone = $2 WHERE id = $1::uuid', [f.t.id, KAREN_NUMBER]);
    const agreed = await client(db, f.t, { email: '', name: 'ZZ Cof D Texted', phone: '(813) 555-0193', consentPhone: '8135550193' });
    const r = await desk(f, { contact: agreed, service: 'womens-cut', stylist: SLUG, start: at(f.t, 15).toISO(), card: 'link' });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.cardLink.channel, 'sms');
    assert.equal(r.body.cardLink.sent, true);
    assert.equal(sms.texts.length, 1);
    const [text] = sms.texts;
    assert.equal(text.to, '+18135550193');
    assert.equal(text.from, KAREN_NUMBER);
    assert.match(text.body, /Tap to confirm your card: \S+/);
    assert.equal(toGsm(text.body), text.body, 'in the plain alphabet');
    const a = await byRef(db, r.body.ref);
    assert.deepEqual(readCardLink(tokenIn(text.body), a.id), { saved: false });
    const { rows: [kept] } = await db.query("SELECT body FROM client_texts WHERE contact_id = $1 AND kind = 'card_link'", [agreed]);
    assert.match(kept.body, /\[card link\]/);
    assert.equal(kept.body.includes('c='), false, 'the Activity never holds the link');

    // No consent on record: nothing is texted, and the desk is told.
    const silent = await client(db, f.t, { email: '', name: 'ZZ Cof D Silent', phone: '(813) 555-0196' });
    const quiet = await desk(f, { contact: silent, service: 'womens-cut', stylist: SLUG, start: at(f.t, 16).toISO(), card: 'link' });
    assert.equal(quiet.status, 201, JSON.stringify(quiet.body));
    assert.equal(quiet.body.cardLink.sent, false);
    assert.equal(sms.texts.length, 1);
    assert.equal(box.mails.length, 0);
  } finally {
    setStripeTransport(null);
    sms.restore();
    box.restore();
    restoreEnv();
    await restore(db, f);
    await cleanup(db);
  }
});

test('the ticket: a held visit gets a fresh link or the card on file, and only in its own chair', { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const restoreEnv = quietEnv();
  const box = mailbox();
  const f = await setup(db);
  try {
    noStripe();
    const c = await client(db, f.t, { email: 'zz-cof-d5@example.com', card: true, cardEmail: 'zz-cof-d5@example.com' });
    const r = await desk(f, { contact: c, service: 'womens-cut', stylist: SLUG, start: at(f.t, 17).toISO(), card: 'link' });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const ref = r.body.ref;
    // Shortened, so the resend is seen to hold it again.
    await db.query("UPDATE appointments SET hold_until = now() + interval '10 minutes' WHERE ref = $1", [ref]);

    const elsewhere = await ticket(f, { ref, action: 'card-link' }, f.otherCookie);
    assert.equal(elsewhere.status, 404, 'another chair does not see it');
    assert.equal((await ticket(f, { ref, action: 'card-saved', cardConfirmed: true }, f.otherCookie)).status, 404);

    // The link sent at booking starts the ten minutes too: pressing Send
    // card link straight after booking would text or email the client twice.
    const first = await ticket(f, { ref, action: 'card-link' });
    assert.equal(first.status, 409, 'the link sent at booking counts');
    assert.equal(first.body.code, 'LINK_RECENT');
    assert.equal(linkMails(box).length, 1);
    await db.query("UPDATE appointments SET card_link_sent_at = now() - interval '11 minutes' WHERE ref = $1", [ref]);

    const again = await ticket(f, { ref, action: 'card-link' });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.cardLink.sent, true);
    assert.ok(Math.abs((await byRef(db, ref)).hold_min - 1380) < 2, 'held 23 hours again');
    assert.equal(linkMails(box).length, 2);
    const soon = await ticket(f, { ref, action: 'card-link' });
    assert.equal(soon.status, 409, 'one link per ten minutes');
    assert.equal(soon.body.code, 'LINK_RECENT');
    assert.equal(linkMails(box).length, 2);

    const unconfirmed = await ticket(f, { ref, action: 'card-saved' });
    assert.equal(unconfirmed.status, 400);
    assert.equal(unconfirmed.body.code, 'CARD_NOT_CONFIRMED');

    const saved = await ticket(f, { ref, action: 'card-saved', cardConfirmed: true, policyVersion: 1, policyFee: 2500 });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const a = await byRef(db, ref);
    assert.equal(a.hold_until, null);
    assert.equal(a.card_source, 'saved_desk');
    assert.equal(a.card_confirmed_by, f.owner.id);
    assert.equal(confirmations(box).length, 1);

    const late = await ticket(f, { ref, action: 'card-link' });
    assert.equal(late.status, 409, 'nothing to send once it is confirmed');
  } finally {
    setStripeTransport(null);
    box.restore();
    restoreEnv();
    await restore(db, f);
    await cleanup(db);
  }
});

test('Karen by text: a YES holds the time and replies with the link; it never confirms', { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const restoreEnv = quietEnv();
  const box = mailbox();
  const f = await setup(db);
  try {
    noStripe();
    const tenant = await tenantForUser({ tenant_id: f.t.id });
    const day = at(f.t, 9).toISODate();

    // Texting from the phone the card was saved under: the link shows it.
    const own = await client(db, f.t, {
      email: 'zz-cof-d6@example.com', name: 'ZZ Cof D Own', phone: '(813) 555-0194',
      card: true, cardEmail: 'zz-cof-d6-card@example.com', cardPhone: '(813) 555-0194',
    });
    const { ai, seen } = proposer(day);
    await karenReply(tenant, '+18135550194', 'can I book a haircut with ZZ?', db, { ai });
    assert.match(seen.proposal.next, /card on file/, 'the model is told it is not a plain booking');
    const { rows: before } = await db.query('SELECT 1 FROM appointments WHERE contact_id = $1', [own]);
    assert.equal(before.length, 0, 'proposing books nothing');

    const reply = await karenReply(tenant, '+18135550194', 'yes', db, { ai: never });
    assert.match(reply, /is held for you until .*Tap to confirm your card: \S+/s);
    assert.doesNotMatch(reply, /You're booked/);
    assert.equal(toGsm(reply), reply);
    const { rows: [a] } = await db.query(
      `SELECT id, status, card_pm_id, EXTRACT(EPOCH FROM (hold_until - now())) / 60 AS hold_min
         FROM appointments WHERE contact_id = $1`, [own]);
    assert.equal(a.status, 'booked');
    assert.equal(a.card_pm_id, null, 'not confirmed on YES');
    assert.ok(Math.abs(a.hold_min - 1380) < 2, `held 23 hours (${a.hold_min} min)`);
    assert.deepEqual(readCardLink(tokenIn(reply), a.id), { saved: true });
    assert.equal(box.mails.length, 0, 'no confirmation until the card');
    const { rows: kept } = await db.query("SELECT body FROM client_texts WHERE contact_id = $1 AND direction = 'out'", [own]);
    assert.ok(kept.every((k) => !k.body.includes('c=')), 'the Activity never holds the link');
    const { rows: [thread] } = await db.query("SELECT state FROM karen_threads WHERE phone = '8135550194'");
    assert.equal(JSON.stringify(thread.state).includes('c='), false, "nor does the model's history");

    // Texting from another phone than the card's: the link only adds a new card.
    const elsewhere = await client(db, f.t, {
      email: 'zz-cof-d7@example.com', name: 'ZZ Cof D Else', phone: '(813) 555-0195',
      card: true, cardEmail: 'zz-cof-d7@example.com', cardPhone: '(813) 555-0170',
    });
    const second = proposer(day);
    await karenReply(tenant, '+18135550195', 'book me a haircut with ZZ please', db, { ai: second.ai });
    const reply2 = await karenReply(tenant, '+18135550195', 'yes', db, { ai: never });
    const { rows: [b] } = await db.query('SELECT id FROM appointments WHERE contact_id = $1', [elsewhere]);
    assert.deepEqual(readCardLink(tokenIn(reply2), b.id), { saved: false });
  } finally {
    setStripeTransport(null);
    box.restore();
    restoreEnv();
    await restore(db, f);
    await cleanup(db);
  }
});

test("Karen by text for a team member: booked, waiting for the client's card; the link goes to the client", { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const restoreEnv = quietEnv();
  const box = mailbox();
  const f = await setup(db);
  try {
    noStripe();
    const tenant = await tenantForUser({ tenant_id: f.t.id });
    const { ai } = proposer(at(f.t, 9).toISODate(), { name: 'ZZ Cof D Desk', client_email: 'zz-cof-d8@example.com' });
    await karenReply(tenant, `+1${STYLIST_PHONE}`, 'book ZZ Cof D Desk a haircut', db, { ai });
    const reply = await karenReply(tenant, `+1${STYLIST_PHONE}`, 'yes', db, { ai: never });
    assert.match(reply, /^Booked, waiting for the client's card\./);
    assert.doesNotMatch(reply, /c=|appointment\?ref/, 'the team member never gets the link');
    const { rows: [a] } = await db.query(
      `SELECT id, card_pm_id, hold_until FROM appointments WHERE guest_email = 'zz-cof-d8@example.com'`);
    assert.ok(a.hold_until, 'held');
    assert.equal(a.card_pm_id, null);
    assert.equal(box.mails.length, 1, 'the link, and no confirmation');
    assert.deepEqual([].concat(box.mails[0].to), ['zz-cof-d8@example.com']);
    assert.deepEqual(readCardLink(tokenIn(mailText(box.mails[0])), a.id), { saved: false });
  } finally {
    setStripeTransport(null);
    box.restore();
    restoreEnv();
    await restore(db, f);
    await cleanup(db);
  }
});

test('the desk and the ticket: a policy changed between showing it and booking is refused, and nothing is attached', { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const restoreEnv = quietEnv();
  const box = mailbox();
  const f = await setup(db);
  try {
    noStripe();
    const c = await client(db, f.t, { email: 'zz-cof-d9@example.com', card: true, cardEmail: 'zz-cof-d9@example.com' });
    // The owner widens the cancel window after the desk read out version 1.
    await db.query('UPDATE tenants SET noshow_policy = $2::jsonb WHERE id = $1::uuid',
      [f.t.id, JSON.stringify({ ...POLICY, windowHours: 48, version: 2 })]);
    const base = { service: 'womens-cut', stylist: SLUG, contact: c, card: 'saved', cardConfirmed: true, policyVersion: 1, policyFee: 2500 };
    const stale = await desk(f, { ...base, start: at(f.t, 11).toISO() });
    assert.equal(stale.status, 409, JSON.stringify(stale.body));
    assert.equal(stale.body.code, 'POLICY_CHANGED');
    const { rows } = await db.query('SELECT 1 FROM appointments WHERE contact_id = $1', [c]);
    assert.equal(rows.length, 0, 'the booking went with the refusal');
    const fresh = await desk(f, { ...base, policyVersion: 2, start: at(f.t, 11).toISO() });
    assert.equal(fresh.status, 201, JSON.stringify(fresh.body));
    assert.equal((await byRef(db, fresh.body.ref)).policy.windowHours, 48, 'what was read out is what is stored');

    // The ticket's Use saved card, likewise.
    const held = await desk(f, { contact: c, service: 'womens-cut', stylist: SLUG, start: at(f.t, 14).toISO(), card: 'link' });
    assert.equal(held.status, 201, JSON.stringify(held.body));
    const old = await ticket(f, { ref: held.body.ref, action: 'card-saved', cardConfirmed: true, policyVersion: 1, policyFee: 2500 });
    assert.equal(old.status, 409);
    assert.equal(old.body.code, 'POLICY_CHANGED');
    assert.equal((await byRef(db, held.body.ref)).card_pm_id, null);
    assert.equal((await ticket(f, { ref: held.body.ref, action: 'card-saved', cardConfirmed: true, policyVersion: 2, policyFee: 2500 })).status, 200);
  } finally {
    setStripeTransport(null);
    box.restore();
    restoreEnv();
    await restore(db, f);
    await cleanup(db);
  }
});

test('the ticket never sends a card link for a visit that has started', { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const restoreEnv = quietEnv();
  const box = mailbox();
  const f = await setup(db);
  try {
    noStripe();
    const c = await client(db, f.t, { email: 'zz-cof-d10@example.com' });
    const r = await desk(f, { contact: c, service: 'womens-cut', stylist: SLUG, start: at(f.t, 9).toISO(), card: 'link' });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    // As if its start has come while it still waits for a card.
    await db.query(
      `UPDATE appointments SET starts_at = starts_at - (starts_at - (now() - interval '5 minutes')),
              during = tstzrange(lower(during) - (starts_at - (now() - interval '5 minutes')),
                                 upper(during) - (starts_at - (now() - interval '5 minutes')), '[)'),
              hold_until = now() + interval '1 hour' WHERE ref = $1`, [r.body.ref]);
    const late = await ticket(f, { ref: r.body.ref, action: 'card-link' });
    assert.equal(late.status, 409, JSON.stringify(late.body));
    assert.equal(late.body.code, 'VISIT_STARTED');
  } finally {
    setStripeTransport(null);
    box.restore();
    restoreEnv();
    await restore(db, f);
    await cleanup(db);
  }
});

// Luis, 2026-12-01: each stylist sets their own no-show fee "just like they
// set a price"; and (via Chief) no fee for a stylist until they have a login.
test("each stylist's own fee: saved with their prices, used for new bookings, kept by those already made", { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const restoreEnv = quietEnv();
  const box = mailbox();
  const f = await setup(db);
  try {
    noStripe();
    const c = await client(db, f.t, { email: 'zz-cof-dfc@example.com', card: true, cardEmail: 'zz-cof-dfc@example.com' });
    const saved = { contact: c, service: 'womens-cut', stylist: SLUG, card: 'saved', cardConfirmed: true, policyVersion: 1 };
    // The policy is stored on a booking when its card is attached: at once
    // for a saved card at the desk.
    const before = await desk(f, { ...saved, policyFee: 2500, start: at(f.t, 9).toISO() });
    assert.equal(before.status, 201, JSON.stringify(before.body));
    assert.equal((await byRef(db, before.body.ref)).policy.feeCents, 2500, 'the fee their chair had');

    const mineCookie = await sessionFor(f.mine.user);
    const put = await callRoute(profileRoute, '/api/staff/profile', { services: { cuts: { on: true }, noShowFee: '40' } }, 'PATCH', mineCookie);
    assert.equal(put.status, 200, JSON.stringify(put.body));
    const { rows: [onChair] } = await db.query('SELECT noshow_fee_cents FROM stylists WHERE id = $1', [f.mine.stylistId]);
    assert.equal(onChair.noshow_fee_cents, 4000, 'copied onto their chair');
    // What the desk reads out comes from Money's settings, chair by chair.
    const cfg = await callRoute(moneyRoute, '/api/staff/money', undefined, 'GET', f.ownerCookie);
    assert.equal(cfg.status, 200, JSON.stringify(cfg.body));
    // `own` is the chair's own no-show policy (074); none set here.
    assert.deepEqual(cfg.body.chairs[SLUG], { fee: 4000, own: null, login: true });

    // The desk read out the old $25: refused, as for any policy change.
    const stale = await desk(f, { ...saved, policyFee: 2500, start: at(f.t, 11).toISO() });
    assert.equal(stale.status, 409, JSON.stringify(stale.body));
    assert.equal(stale.body.code, 'POLICY_CHANGED');
    const unsaid = await desk(f, { ...saved, start: at(f.t, 11).toISO() });
    assert.equal(unsaid.status, 400, 'the fee read out must be sent too');
    assert.equal(unsaid.body.code, 'POLICY_NOT_SHOWN');
    const after = await desk(f, { ...saved, policyFee: 4000, start: at(f.t, 11).toISO() });
    assert.equal(after.status, 201, JSON.stringify(after.body));
    const b = await byRef(db, after.body.ref);
    assert.equal(b.policy.feeCents, 4000, 'their own fee from now on');
    assert.match(b.policy.consent, /charges \$40 if you miss/);
    assert.equal((await byRef(db, before.body.ref)).policy.feeCents, 2500, 'a booking already made keeps what was agreed');

    // $0, or emptied: no fee and no card, and never a salon fee behind it
    // (Luis via Chief, 2026-12-02).
    for (const typed of ['0', '']) {
      const z = await callRoute(profileRoute, '/api/staff/profile', { services: { cuts: { on: true }, noShowFee: typed } }, 'PATCH', mineCookie);
      assert.equal(z.status, 200, JSON.stringify(z.body));
      const { rows: [cleared] } = await db.query('SELECT noshow_fee_cents FROM stylists WHERE id = $1', [f.mine.stylistId]);
      assert.equal(cleared.noshow_fee_cents, null, `"${typed}" is no fee`);
    }
    const plain = await desk(f, { name: 'ZZ Cof D Nofee', email: 'zz-cof-dnf@example.com', service: 'womens-cut', stylist: SLUG, start: at(f.t, 13).toISO() });
    assert.equal(plain.status, 201, JSON.stringify(plain.body));
    assert.equal((await byRef(db, plain.body.ref)).card_pm_id, null, 'booked with no card');
  } finally {
    setStripeTransport(null);
    box.restore();
    restoreEnv();
    await restore(db, f);
    await cleanup(db);
  }
});

test('a chair with no login is never covered: it books with no card and no fee, whatever the policy lists', { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const restoreEnv = quietEnv();
  const box = mailbox();
  const f = await setup(db);
  try {
    noStripe();
    const { rows: [s] } = await db.query(
      `INSERT INTO stylists (tenant_id, slug, name, active, service_details)
       VALUES ($1, 'zz-cof-dl', 'Zzlogin Nobody', true, '{"lunch": false}'::jsonb) RETURNING id`, [f.t.id]);
    await db.query(`INSERT INTO stylist_services (stylist_id, service_id)
                    SELECT $1, id FROM services WHERE tenant_id = $2 AND active ON CONFLICT DO NOTHING`, [s.id, f.t.id]);
    for (let d = 0; d <= 6; d += 1) {
      await db.query("INSERT INTO stylist_hours (stylist_id, weekday, starts_at, ends_at) VALUES ($1, $2, '07:00', '21:00')", [s.id, d]);
    }
    await db.query('UPDATE tenants SET noshow_policy = $2::jsonb WHERE id = $1::uuid', [f.t.id, JSON.stringify({ ...POLICY, stylists: null })]);
    // A front-desk login that only shares the chair's first name is not that
    // stylist's login: no coverage, and no say over its fees (review, 2026-12-02).
    await db.query(
      `INSERT INTO staff_users (tenant_id, email, password_hash, name, role, onboarded_at)
       VALUES ($1, 'zz-cof-dl-desk@example.com', 'x', 'Zzlogin Frontdesk', 'front_desk', now())`, [f.t.id]);
    const r = await desk(f, { name: 'ZZ Cof D Nologin', email: 'zz-cof-dnl@example.com', service: 'womens-cut', stylist: 'zz-cof-dl', start: at(f.t, 10).toISO() });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.ok(!r.body.cardRequired, 'no card asked');
    const a = await byRef(db, r.body.ref);
    assert.equal(a.hold_until, null, 'booked outright, not held for a card');
    assert.equal(a.policy, null, 'nothing agreed, so nothing can ever be charged');
  } finally {
    setStripeTransport(null);
    box.restore();
    restoreEnv();
    await restore(db, f);
    await cleanup(db);
  }
});

// Review, 2026-12-02: a chair matched by first name to an owner's login (as
// Dina's bookable chair is to her Owner login) is that stylist's: covered,
// and the Team window offers its fee box.
test("a chair matched to the owner's login by first name is covered and offers its fee box", { skip }, async () => {
  const db = pool();
  await cleanup(db);
  const restoreEnv = quietEnv();
  const box = mailbox();
  const f = await setup(db);
  try {
    noStripe();
    const { rows: [s] } = await db.query(
      `INSERT INTO stylists (tenant_id, slug, name, active, service_details)
       VALUES ($1, 'zz-cof-dl', 'ZZ Ownerchair', true, '{"lunch": false}'::jsonb) RETURNING id`, [f.t.id]);
    await db.query(`INSERT INTO stylist_services (stylist_id, service_id)
                    SELECT $1, id FROM services WHERE tenant_id = $2 AND active ON CONFLICT DO NOTHING`, [s.id, f.t.id]);
    for (let d = 0; d <= 6; d += 1) {
      await db.query("INSERT INTO stylist_hours (stylist_id, weekday, starts_at, ends_at) VALUES ($1, $2, '07:00', '21:00')", [s.id, d]);
    }
    await db.query('UPDATE tenants SET noshow_policy = $2::jsonb WHERE id = $1::uuid', [f.t.id, JSON.stringify({ ...POLICY, stylists: null })]);
    const listed = (await listStandalone(db, f.t.id)).find((x) => x.id === `st_${s.id}`);
    assert.equal(listed.noLogin, true, 'no login linked');
    assert.equal(listed.feeLogin, true, "but the owner's own chair, so it has a fee box");
    // No fee of her own yet: no card (Luis via Chief, 2026-12-02).
    const free = await desk(f, { name: 'ZZ Cof D Ownerfree', email: 'zz-cof-dof@example.com', service: 'womens-cut', stylist: 'zz-cof-dl', start: at(f.t, 8).toISO() });
    assert.equal(free.status, 201, JSON.stringify(free.body));
    await db.query('UPDATE stylists SET noshow_fee_cents = 2500 WHERE id = $1', [s.id]);
    const r = await desk(f, { name: 'ZZ Cof D Ownerclient', email: 'zz-cof-doc@example.com', service: 'womens-cut', stylist: 'zz-cof-dl', start: at(f.t, 10).toISO() });
    assert.equal(r.status, 400, 'covered: a card is needed');
    assert.equal(r.body.code, 'CARD_NEEDED');
  } finally {
    setStripeTransport(null);
    box.restore();
    restoreEnv();
    await restore(db, f);
    await cleanup(db);
  }
});
