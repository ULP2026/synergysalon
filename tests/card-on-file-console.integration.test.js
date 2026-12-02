/**
 * What the console's card-on-file screens read from the server (Task 12):
 *
 *   - GET /api/staff/money says who may change the settings (`canEdit`),
 *     who may decide a fee (`canReview`), and whether card charges are
 *     switched on at all (`chargesReady`), so the console follows the
 *     server's own rules rather than guessing from a role.
 *   - GET /api/staff/money?card=<client> is the desk's look at a client's
 *     card on file: its brand and last 4 only, and only when it can be
 *     reused (a card with nowhere to send a code is not offered: why says
 *     so). Another chair's client is 404.
 *   - A held ticket carries `holdUntil`, for "Awaiting card · until 3:45 PM",
 *     and Appt. Book marks the visit `awaitingCard`.
 *
 * Through the real handlers, with no Stripe call (a stand-in that fails the
 * test if asked). Rows are zz-cof-u and removed before and after; the
 * salon's policy is put back.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { DateTime } from 'luxon';

import { takeTurnsWithCardFixtures } from './card-fixtures-lock.js';

import { createSession } from '../api/_lib/auth.js';
import { pool } from '../api/_lib/db.js';
import { ensureSchema } from '../api/_lib/ensure-schema.js';
import { setGoogleReaderForTests } from '../api/_lib/google-busy.js';
import { setStripeTransport } from '../api/_lib/stripe.js';
import ticketRoute from '../api/staff/_routes/appointment.js';
import bookRoute from '../api/staff/_routes/book.js';
import diary from '../api/staff/_routes/diary.js';
import money from '../api/staff/_routes/money.js';

const skip = process.env.DATABASE_URL ? false : 'DATABASE_URL is not set';
takeTurnsWithCardFixtures();

const SLUG = 'zz-cof-u';
const OTHER = 'zz-cof-un';
const POLICY = { on: true, windowHours: 24, graceMin: 20, stylists: [SLUG], version: 1 };

function call(route, url, cookie, method = 'GET', body) {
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

async function sessionFor(user) {
  const res = { headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; } };
  await createSession(res, user);
  return String(res.headers['set-cookie']).split(';')[0];
}

async function cleanup(db) {
  const zzStylists = "SELECT id FROM stylists WHERE slug IN ('zz-cof-u', 'zz-cof-un')";
  const zzUsers = "SELECT id FROM staff_users WHERE email LIKE 'zz-cof-u%'";
  await db.query(`DELETE FROM appointments WHERE ref LIKE 'ZZCOFU%' OR stylist_id IN (${zzStylists})`);
  await db.query("DELETE FROM contacts WHERE email LIKE 'zz-cof-u%'");
  await db.query(`DELETE FROM stylist_hours WHERE stylist_id IN (${zzStylists})`);
  await db.query(`DELETE FROM stylists WHERE id IN (${zzStylists})`);
  await db.query(`DELETE FROM staff_sessions WHERE user_id IN (${zzUsers})`);
  await db.query("DELETE FROM staff_users WHERE email LIKE 'zz-cof-u%'");
}

async function person(db, t, key, role) {
  return (await db.query(
    `INSERT INTO staff_users (tenant_id, email, password_hash, name, role, onboarded_at, google_ics)
     VALUES ($1, $2, 'x', $3, $4, now(), 'x') RETURNING *`,
    [t.id, `zz-cof-u-${key}@example.com`, `ZZ Cof U ${key}`, role])).rows[0];
}

async function chair(db, t, slug, userId) {
  return (await db.query(
    `INSERT INTO stylists (tenant_id, slug, name, staff_user_id, active, service_details, noshow_fee_cents)
     VALUES ($1, $2, $3, $4, true, '{"lunch": false}'::jsonb, 2500) RETURNING id`,
    [t.id, slug, `ZZ Cof ${slug}`, userId])).rows[0].id;
}

async function client(db, t, key, { card = false, cardEmail = null } = {}) {
  const { rows: [c] } = await db.query(
    `INSERT INTO contacts (tenant_id, name, email, phone, source, status)
     VALUES ($1, $2, $3, '', 'test', 'booked') RETURNING id`,
    [t.id, `ZZ Cof U ${key}`, `zz-cof-u-${key}@example.com`]);
  if (card) {
    await db.query(
      `UPDATE contacts SET card_pm_id = 'pm_zz_cof_u', card_brand = 'visa', card_last4 = '4242', card_exp_month = 8,
              card_exp_year = $2::int, card_saved_at = now(), card_email = $3::text WHERE id = $1::uuid`,
      [c.id, new Date().getUTCFullYear() + 2, cardEmail]);
  }
  return c.id;
}

test('the console reads who may act, the desk card and a held visit from the server', { skip }, async () => {
  await ensureSchema();
  const db = pool();
  await cleanup(db);
  const { rows: [t] } = await db.query(
    "SELECT id, timezone, to_jsonb(tenants) -> 'noshow_policy' AS noshow_policy FROM tenants WHERE slug = 'synergy'");
  setStripeTransport(async (method, path) => { throw new Error(`unexpected Stripe call ${method} ${path}`); });
  setGoogleReaderForTests(async () => []);
  try {
    const owner = await person(db, t, 'owner', 'owner');
    const manager = await person(db, t, 'manager', 'manager');
    const mine = await person(db, t, 'mine', 'stylist');
    const other = await person(db, t, 'other', 'stylist');
    const mineId = await chair(db, t, SLUG, mine.id);
    await chair(db, t, OTHER, other.id);
    for (let d = 0; d <= 6; d += 1) {
      await db.query("INSERT INTO stylist_hours (stylist_id, weekday, starts_at, ends_at) VALUES ($1, $2, '07:00', '21:00')", [mineId, d]);
    }
    await db.query(
      `INSERT INTO stylist_services (stylist_id, service_id)
       SELECT $1, id FROM services WHERE tenant_id = $2 AND active ON CONFLICT DO NOTHING`, [mineId, t.id]);
    await db.query('UPDATE tenants SET noshow_policy = $2::jsonb WHERE id = $1::uuid', [t.id, JSON.stringify(POLICY)]);
    const cookie = {
      owner: await sessionFor(owner), manager: await sessionFor(manager),
      mine: await sessionFor(mine), other: await sessionFor(other),
    };

    // Who may do what, as the server decides it.
    const o = await call(money, '/api/staff/money', cookie.owner);
    assert.equal(o.status, 200);
    assert.equal(o.body.canEdit, true);
    // Luis, 2026-12-01: the stylist whose client it is decides a fee, alone.
    assert.equal(o.body.canReview, false, 'the owner, with no chair, decides none');
    assert.equal(typeof o.body.chargesReady, 'boolean');
    const m = await call(money, '/api/staff/money', cookie.manager);
    assert.equal(m.body.canEdit, false);
    assert.equal(m.body.canReview, false, 'nor a manager with no chair');
    const s = await call(money, '/api/staff/money', cookie.mine);
    assert.equal(s.body.canEdit, false);
    assert.equal(s.body.canReview, true, "the stylist decides their own clients' fees");

    // The desk's look at a client's card: brand and last 4, only when reusable.
    const usable = await client(db, t, 'usable', { card: true, cardEmail: 'zz-cof-u-usable@example.com' });
    const nowhere = await client(db, t, 'nowhere', { card: true });
    const none = await client(db, t, 'none');
    const expired = await client(db, t, 'expired', { card: true, cardEmail: 'zz-cof-u-expired@example.com' });
    await db.query('UPDATE contacts SET card_exp_year = 2020 WHERE id = $1::uuid', [expired]);
    let r = await call(money, `/api/staff/money?card=${usable}`, cookie.owner);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { card: { brand: 'visa', last4: '4242' }, reason: null });
    assert.ok(!JSON.stringify(r.body).includes('pm_'), 'never the payment method');
    assert.ok(!JSON.stringify(r.body).includes('@'), 'never where a code would go');
    r = await call(money, `/api/staff/money?card=${nowhere}`, cookie.owner);
    assert.deepEqual(r.body, { card: null, reason: 'no_destination' });
    r = await call(money, `/api/staff/money?card=${none}`, cookie.owner);
    assert.deepEqual(r.body, { card: null, reason: 'none' });
    r = await call(money, `/api/staff/money?card=${expired}`, cookie.owner);
    assert.deepEqual(r.body, { card: null, reason: 'expired' });
    r = await call(money, '/api/staff/money?card=not-a-uuid', cookie.owner);
    assert.equal(r.status, 404);

    // The policy on and card charges off (switched off after it was turned
    // on): the desk cannot book the covered stylist, and is told why in its
    // own words, not the guest's "Please call the salon".
    setStripeTransport(null);
    const savedKey = process.env.STRIPE_SECRET_KEY;
    delete process.env.STRIPE_SECRET_KEY;
    try {
      const at = DateTime.now().setZone(t.timezone).plus({ days: 2 }).set({ hour: 15, minute: 0, second: 0, millisecond: 0 });
      const off = await call(bookRoute, '/api/staff/book', cookie.owner, 'POST', {
        contact: usable, service: 'womens-cut', stylist: SLUG, start: at.toISO(), card: 'link',
      });
      assert.equal(off.status, 503);
      assert.equal(off.body.error, "Card charges are off, so this stylist can't be booked until they're back on.");
      const { rows: [{ n }] } = await db.query('SELECT count(*)::int AS n FROM appointments WHERE stylist_id = $1::uuid', [mineId]);
      assert.equal(n, 0, 'nothing booked');
    } finally {
      if (savedKey !== undefined) process.env.STRIPE_SECRET_KEY = savedKey;
      setStripeTransport(async (method, path) => { throw new Error(`unexpected Stripe call ${method} ${path}`); });
    }

    // A held visit for the usable client in Mine's chair, tomorrow at noon.
    const { rows: [svc] } = await db.query("SELECT id FROM services WHERE tenant_id = $1 AND slug = 'womens-cut'", [t.id]);
    const start = DateTime.now().setZone(t.timezone).plus({ days: 1 }).set({ hour: 12, minute: 0, second: 0, millisecond: 0 });
    const holdUntil = new Date(Date.now() + 3 * 3600000).toISOString();
    await db.query(
      `INSERT INTO appointments (tenant_id, ref, stylist_id, service_id, contact_id, starts_at, duration_min, buffer_min,
                                 during, guest_name, guest_email, guest_phone, manage_token, status, hold_until, channel)
       VALUES ($1::uuid, 'ZZCOFU1', $2::uuid, $3::uuid, $4::uuid, $5::timestamptz, 30, 0,
               tstzrange($5::timestamptz, $5::timestamptz + interval '30 minutes', '[)'),
               'ZZ Cof U usable', 'zz-cof-u-usable@example.com', '', 'tok-zzcofu1', 'booked', $6::timestamptz, 'staff')`,
      [t.id, mineId, svc.id, usable, start.toISO(), holdUntil]);

    // In Mine's chair: Mine sees the card; Other (another chair) is 404.
    r = await call(money, `/api/staff/money?card=${usable}`, cookie.mine);
    assert.equal(r.status, 200);
    assert.equal(r.body.card.last4, '4242');
    r = await call(money, `/api/staff/money?card=${usable}`, cookie.other);
    assert.equal(r.status, 404);

    const ticket = await call(ticketRoute, '/api/staff/appointment?ref=ZZCOFU1', cookie.owner);
    assert.equal(ticket.status, 200);
    assert.equal(ticket.body.payment.status, 'awaiting_card');
    assert.equal(new Date(ticket.body.holdUntil).toISOString(), holdUntil);

    const day = await call(diary, `/api/staff/diary?date=${start.toISODate()}`, cookie.owner);
    assert.equal(day.status, 200);
    const held = day.body.appointments.find((a) => a.ref === 'ZZCOFU1');
    assert.ok(held, 'the held visit is on the book');
    assert.equal(held.awaitingCard, true);

    // Once a card is saved it no longer reads as waiting.
    await db.query("UPDATE appointments SET hold_until = NULL, card_pm_id = 'pm_zz_cof_u' WHERE ref = 'ZZCOFU1'");
    const after = await call(diary, `/api/staff/diary?date=${start.toISODate()}`, cookie.owner);
    assert.equal(after.body.appointments.find((a) => a.ref === 'ZZCOFU1').awaitingCard, false);
    const saved = await call(ticketRoute, '/api/staff/appointment?ref=ZZCOFU1', cookie.owner);
    assert.equal(saved.body.holdUntil, null);
  } finally {
    setStripeTransport(null);
    setGoogleReaderForTests(null);
    await db.query('UPDATE tenants SET noshow_policy = $2::jsonb WHERE id = $1::uuid',
      [t.id, t.noshow_policy ? JSON.stringify(t.noshow_policy) : null]);
    await cleanup(db);
  }
});
