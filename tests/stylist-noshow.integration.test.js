/**
 * Each stylist's own no-show policy, and an owner or admin who also works as
 * a stylist (074; Luis via Chief, 2026-12-11).
 *
 * - The copy-over: when the column first appears, each active chair takes
 *   the salon's policy as it stood for them, and the salon's is switched off.
 * - PATCH /api/staff/money { noShow }: the owner and admins set a stylist's
 *   on/off, cancel window and grace period; a stylist cannot (self-edit is
 *   off); switching on needs a login and card charges.
 * - policyFor and the website's cardPolicy read each stylist's own.
 * - "Also works as a stylist": an admin is bookable only with it on, and it
 *   cannot be switched off while visits are still to come.
 *
 * Runs on a tenant of its own (ZZ), created and removed here.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { takeTurnsWithCardFixtures } from './card-fixtures-lock.js';

import { createSession } from '../api/_lib/auth.js';
import { pool } from '../api/_lib/db.js';
import { ensureSchema } from '../api/_lib/ensure-schema.js';
import { NOSHOW_CHAIRS_SQL } from '../api/_lib/noshow-chairs.js';
import { policyFor } from '../api/_lib/noshow-policy.js';
import { setStripeTransport } from '../api/_lib/stripe.js';
import { STYLIST_NOSHOW_SCHEMA } from '../api/_lib/stylist-noshow-schema.js';
import money from '../api/staff/_routes/money.js';
import team from '../api/staff/_routes/team.js';

const skip = process.env.DATABASE_URL ? false : 'DATABASE_URL is not set';
takeTurnsWithCardFixtures();
const TENANT = 'zz-stylns';

function call(handler, url, cookie, method, body) {
  return new Promise((resolve) => {
    const out = {
      statusCode: 200, headers: {},
      status(c) { this.statusCode = c; return this; },
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; return this; },
      end(text) { resolve({ status: this.statusCode, body: text ? JSON.parse(text) : null }); },
    };
    handler({ method, url, headers: { cookie, host: 'localhost' }, body }, out);
  });
}
const moneyCall = (c, m, b) => call(money, '/api/staff/money', c, m, b);
const teamCall = (c, b) => call(team, '/api/staff/team', c, 'POST', b);

async function sessionFor(user) {
  const res = { headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; } };
  await createSession(res, user);
  return String(res.headers['set-cookie']).split(';')[0];
}
async function cleanup(db) {
  const t = `(SELECT id FROM tenants WHERE slug = '${TENANT}')`;
  await db.query(`DELETE FROM appointments WHERE tenant_id IN ${t}`);
  await db.query(`DELETE FROM stylist_services WHERE stylist_id IN (SELECT id FROM stylists WHERE tenant_id IN ${t})`);
  await db.query(`DELETE FROM stylist_hours WHERE stylist_id IN (SELECT id FROM stylists WHERE tenant_id IN ${t})`);
  await db.query(`DELETE FROM stylists WHERE tenant_id IN ${t}`);
  await db.query(`DELETE FROM contacts WHERE tenant_id IN ${t}`);
  await db.query(`DELETE FROM staff_sessions WHERE user_id IN (SELECT id FROM staff_users WHERE tenant_id IN ${t})`);
  await db.query(`DELETE FROM staff_users WHERE tenant_id IN ${t}`);
  await db.query(`DELETE FROM services WHERE tenant_id IN ${t}`);
  await db.query(`DELETE FROM tenants WHERE slug = '${TENANT}'`);
}

async function makeSalon(db) {
  const { rows: [t] } = await db.query(
    "INSERT INTO tenants (slug, name, timezone) VALUES ($1::text, 'ZZ Stylist NS', 'America/New_York') RETURNING *", [TENANT]);
  const add = async (email, name, role, extra = {}) => (await db.query(
    `INSERT INTO staff_users (tenant_id, email, password_hash, name, role, onboarded_at, services, phone)
     VALUES ($1, $2, 'x', $3, $4, now(), $5::jsonb, '8135550100') RETURNING *`,
    [t.id, email, name, role, JSON.stringify(extra.services || {})])).rows[0];
  return { t, add };
}

test('the copy-over gives each chair the salon policy as it stood for them, then switches the salon off', { skip }, async () => {
  await ensureSchema();
  const db = pool();
  await cleanup(db);
  const c = await db.connect();
  try {
    const { t } = await makeSalon(db);
    const chair = (slug) => c.query("INSERT INTO stylists (tenant_id, slug, name, active) VALUES ($1, $2, $2, true)", [t.id, slug]);
    // Run as if 074 had not happened yet, inside a transaction thrown away.
    await c.query('BEGIN');
    await c.query('ALTER TABLE stylists DROP COLUMN noshow');
    await c.query('UPDATE tenants SET noshow_policy = $2::jsonb WHERE id = $1',
      [t.id, JSON.stringify({ on: true, windowHours: 48, graceMin: 15, stylists: ['zz-in'], version: 4 })]);
    await chair('zz-in');
    await chair('zz-out');
    await c.query(STYLIST_NOSHOW_SCHEMA[0]);
    const { rows } = await c.query('SELECT slug, noshow FROM stylists WHERE tenant_id = $1 ORDER BY slug', [t.id]);
    assert.deepEqual(rows.map((r) => [r.slug, r.noshow]), [
      ['zz-in', { on: true, windowHours: 48, graceMin: 15, version: 4 }],
      ['zz-out', { on: false, windowHours: 48, graceMin: 15, version: 4 }],
    ]);
    const { rows: [after] } = await c.query('SELECT noshow_policy AS p FROM tenants WHERE id = $1', [t.id]);
    assert.equal(after.p.on, false, 'the salon policy is off: a chair added later starts Off');
    assert.equal(after.p.windowHours, 48, 'the rest of it is kept');
    // Run again: the column is there, so nothing is copied twice.
    await c.query("UPDATE stylists SET noshow = '{\"on\":false,\"windowHours\":2,\"graceMin\":0,\"version\":9}' WHERE slug = 'zz-in' AND tenant_id = $1", [t.id]);
    await c.query(STYLIST_NOSHOW_SCHEMA[0]);
    const { rows: [kept] } = await c.query("SELECT noshow FROM stylists WHERE slug = 'zz-in' AND tenant_id = $1", [t.id]);
    assert.equal(kept.noshow.version, 9);
  } finally {
    await c.query('ROLLBACK').catch(() => {});
    c.release();
    await cleanup(db);
  }
});

test('the owner sets a stylist own no-show policy; a stylist cannot; coverage follows it', { skip }, async () => {
  await ensureSchema();
  const db = pool();
  await cleanup(db);
  try {
    const { t, add } = await makeSalon(db);
    const owner = await add('zz-stylns-owner@example.com', 'Owna ZZ', 'owner');
    const nina = await add('zz-stylns-nina@example.com', 'Nina ZZ', 'stylist', { services: { cuts: { on: true } } });
    await db.query("INSERT INTO stylists (tenant_id, slug, name, active, staff_user_id, noshow_fee_cents) VALUES ($1, 'zz-stylns-nina', 'Nina ZZ', true, $2, 2500)", [t.id, nina.id]);
    await db.query("INSERT INTO stylists (tenant_id, slug, name, active, noshow_fee_cents) VALUES ($1, 'zz-stylns-nolo', 'Nolo ZZ', true, 2500)", [t.id]);
    await db.query("INSERT INTO stylists (tenant_id, slug, name, active, staff_user_id) VALUES ($1, 'zz-stylns-other', 'Otha ZZ', true, $2)",
      [t.id, (await add('zz-stylns-otha@example.com', 'Otha ZZ', 'stylist')).id]);
    const o = await sessionFor(owner);
    const n = await sessionFor(nina);
    const stored = async (slug) => (await db.query('SELECT noshow FROM stylists WHERE slug = $1 AND tenant_id = $2', [slug, t.id])).rows[0].noshow;
    const covered = async (slug) => {
      const { rows: [r] } = await db.query(
        `SELECT to_jsonb(tenants) -> 'noshow_policy' AS noshow_policy, ${NOSHOW_CHAIRS_SQL} AS noshow_chairs FROM tenants WHERE id = $1`, [t.id]);
      return policyFor({ ...r, name: 'ZZ' }, slug);
    };

    // A stylist sees only their own chair, and cannot change it.
    let r = await moneyCall(n, 'GET');
    assert.deepEqual(Object.keys(r.body.chairs), ['zz-stylns-nina']);
    assert.equal(r.body.noShowSelfEdit, false);
    r = await moneyCall(n, 'PATCH', { noShow: { stylist: 'zz-stylns-nina', windowHours: 2 } });
    assert.equal(r.status, 403);
    assert.equal(await stored('zz-stylns-nina'), null);

    // Card charges off: switching on is refused, the rest may be set.
    setStripeTransport(null);
    r = await moneyCall(o, 'PATCH', { noShow: { stylist: 'zz-stylns-nina', on: true } });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'CHARGES_OFF');
    r = await moneyCall(o, 'PATCH', { noShow: { stylist: 'zz-stylns-nina', windowHours: 48, graceMin: 10 } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(await stored('zz-stylns-nina'), { on: false, windowHours: 48, graceMin: 10, version: 1 });
    assert.equal(await covered('zz-stylns-nina'), null, 'off: not covered');

    // Card charges on (a stand-in Stripe): on, and covered with her own figures.
    setStripeTransport(async () => ({ status: 200, body: {} }));
    try {
      r = await moneyCall(o, 'PATCH', { noShow: { stylist: 'zz-stylns-nina', on: true } });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.deepEqual(r.body.noShow, { on: true, windowHours: 48, graceMin: 10, version: 1 });
      const p = await covered('zz-stylns-nina');
      assert.equal(p.feeCents, 2500);
      assert.equal(p.windowHours, 48);
      assert.equal(p.graceMin, 10);
      // Only her: the others have no policy of their own and the salon's is off.
      assert.equal(await covered('zz-stylns-other'), null);
      // A changed window is a new version (what a guest agrees to changed).
      r = await moneyCall(o, 'PATCH', { noShow: { stylist: 'zz-stylns-nina', windowHours: 24 } });
      assert.equal(r.body.noShow.version, 2);
      // A chair with no login cannot be switched on.
      r = await moneyCall(o, 'PATCH', { noShow: { stylist: 'zz-stylns-nolo', on: true } });
      assert.equal(r.status, 409);
      assert.equal(r.body.code, 'NO_LOGIN');
    } finally {
      setStripeTransport(null);
    }

    // Bad values and unknown fields are refused; nothing changes.
    for (const bad of [{ windowHours: 0 }, { graceMin: 999 }, { on: 'yes' }, { fee: 30 }]) {
      r = await moneyCall(o, 'PATCH', { noShow: { stylist: 'zz-stylns-nina', ...bad } });
      assert.equal(r.status, 400, JSON.stringify(bad));
    }
    assert.equal((await stored('zz-stylns-nina')).windowHours, 24);
    r = await moneyCall(o, 'PATCH', { noShow: { stylist: 'zz-nobody', on: false } });
    assert.equal(r.status, 404);

    // The owner sees every chair, with each one's own policy.
    r = await moneyCall(o, 'GET');
    assert.deepEqual(r.body.chairs['zz-stylns-nina'].own, { on: true, windowHours: 24, graceMin: 10, version: 2 });
    assert.equal(r.body.chairs['zz-stylns-other'].own, null);
  } finally {
    setStripeTransport(null);
    await cleanup(db);
  }
});

test('an admin takes bookings only with Also works as a stylist on, and it waits for visits to be moved', { skip }, async () => {
  await ensureSchema();
  const db = pool();
  await cleanup(db);
  try {
    const { t, add } = await makeSalon(db);
    const owner = await add('zz-stylns-own2@example.com', 'Ownb ZZ', 'owner');
    const sid = await add('zz-stylns-adm@example.com', 'Adma ZZ', 'admin', { services: { cuts: { on: true } } });
    const o = await sessionFor(owner);
    const chairOf = async () => (await db.query('SELECT id, active FROM stylists WHERE staff_user_id = $1', [sid.id])).rows[0] || null;

    // Off by default: saving her services does not make her bookable.
    let r = await teamCall(o, { id: sid.id, action: 'update', services: { cuts: { on: true } } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(await chairOf(), null);
    r = await call(team, '/api/staff/team', o, 'GET');
    const listed = r.body.members.find((m) => m.id === sid.id);
    assert.equal(listed.alsoStylist, false);

    // On: her chair opens.
    r = await teamCall(o, { id: sid.id, action: 'update', alsoStylist: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const chair = await chairOf();
    assert.equal(chair?.active, true);

    // A visit still to come: switching off is refused and nothing changes.
    const { rows: [svc] } = await db.query(
      `INSERT INTO services (tenant_id, slug, name, category, duration_min, active) VALUES ($1, 'zz-stylns-cut', 'ZZ Cut', 'cuts', 30, true) RETURNING id`, [t.id]);
    const { rows: [ct] } = await db.query("INSERT INTO contacts (tenant_id, name, email) VALUES ($1, 'ZZ Guest', 'zz-stylns-guest@example.com') RETURNING id", [t.id]);
    await db.query(
      `INSERT INTO appointments (tenant_id, stylist_id, service_id, contact_id, guest_name, guest_email, starts_at, duration_min, during, status, channel, ref, manage_token)
       VALUES ($1, $2, $3, $4, 'ZZ Guest', 'zz-stylns-guest@example.com', now() + interval '3 days', 30,
               tstzrange(now() + interval '3 days', now() + interval '3 days 30 minutes'), 'booked', 'staff', 'ZZSTYLNS1', 'zz-stylns-token')`,
      [t.id, chair.id, svc.id, ct.id]);
    r = await teamCall(o, { id: sid.id, action: 'update', alsoStylist: false });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'HAS_APPOINTMENTS');
    assert.equal((await chairOf()).active, true);
    const { rows: [u] } = await db.query('SELECT also_stylist FROM staff_users WHERE id = $1', [sid.id]);
    assert.equal(u.also_stylist, true, 'the refusal saved nothing');

    // Moved away (here: cancelled), it switches off and the chair closes.
    await db.query("UPDATE appointments SET status = 'cancelled' WHERE ref = 'ZZSTYLNS1'");
    r = await teamCall(o, { id: sid.id, action: 'update', alsoStylist: false });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await chairOf()).active, false);

    // Only a boolean, and only the owner or an admin sets it.
    r = await teamCall(o, { id: sid.id, action: 'update', alsoStylist: 'yes' });
    assert.equal(r.status, 400);
  } finally {
    await cleanup(db);
  }
});

test('a stylist made Admin keeps working as a stylist: her chair and visits stay', { skip }, async () => {
  await ensureSchema();
  const db = pool();
  await cleanup(db);
  try {
    const { t, add } = await makeSalon(db);
    const owner = await add('zz-stylns-own3@example.com', 'Ownc ZZ', 'owner');
    const sty = await add('zz-stylns-sty@example.com', 'Stya ZZ', 'stylist', { services: { cuts: { on: true } } });
    const desk = await add('zz-stylns-desk@example.com', 'Deska ZZ', 'front_desk');
    const o = await sessionFor(owner);
    const chairOf = async (id) => (await db.query('SELECT id, active FROM stylists WHERE staff_user_id = $1', [id])).rows[0] || null;
    const alsoOf = async (id) => (await db.query('SELECT also_stylist FROM staff_users WHERE id = $1', [id])).rows[0].also_stylist;

    let r = await teamCall(o, { id: sty.id, action: 'update', services: { cuts: { on: true } } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const chair = await chairOf(sty.id);
    assert.equal(chair?.active, true);
    const { rows: [svc] } = await db.query(
      `INSERT INTO services (tenant_id, slug, name, category, duration_min, active) VALUES ($1, 'zz-stylns-cut3', 'ZZ Cut', 'cuts', 30, true) RETURNING id`, [t.id]);
    const { rows: [ct] } = await db.query("INSERT INTO contacts (tenant_id, name, email) VALUES ($1, 'ZZ Guest', 'zz-stylns-guest3@example.com') RETURNING id", [t.id]);
    await db.query(
      `INSERT INTO appointments (tenant_id, stylist_id, service_id, contact_id, guest_name, guest_email, starts_at, duration_min, during, status, channel, ref, manage_token)
       VALUES ($1, $2, $3, $4, 'ZZ Guest', 'zz-stylns-guest3@example.com', now() + interval '3 days', 30,
               tstzrange(now() + interval '3 days', now() + interval '3 days 30 minutes'), 'booked', 'staff', 'ZZSTYLNS3', 'zz-stylns-token3')`,
      [t.id, chair.id, svc.id, ct.id]);

    // The Team window's Save sends the role alone (the switch shows only for
    // owners and admins): promoting her must not close her chair.
    r = await teamCall(o, { id: sty.id, action: 'update', role: 'admin' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await chairOf(sty.id)).active, true);
    assert.equal(await alsoOf(sty.id), true);

    // Somebody with no chair stays off the booking page when promoted.
    r = await teamCall(o, { id: desk.id, action: 'update', role: 'admin' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(await chairOf(desk.id), null);
    assert.equal(await alsoOf(desk.id), false);

    // Said outright, the switch still wins.
    await db.query("UPDATE appointments SET status = 'cancelled' WHERE ref = 'ZZSTYLNS3'");
    r = await teamCall(o, { id: sty.id, action: 'update', role: 'admin', alsoStylist: false });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await chairOf(sty.id)).active, false);

    // The separate role action follows the same rule (Boss, 2026-12-15).
    r = await teamCall(o, { id: sty.id, action: 'role', role: 'stylist' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await chairOf(sty.id)).active, true);
    r = await teamCall(o, { id: sty.id, action: 'role', role: 'admin' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await chairOf(sty.id)).active, true, 'still taking bookings');
    assert.equal(await alsoOf(sty.id), true);
    // Already an admin: the switch is left as the owner set it.
    r = await teamCall(o, { id: sty.id, action: 'update', alsoStylist: false });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    r = await teamCall(o, { id: sty.id, action: 'role', role: 'owner' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(await alsoOf(sty.id), false);
  } finally {
    await cleanup(db);
  }
});
