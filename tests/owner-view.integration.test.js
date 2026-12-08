/**
 * Owner view and Stylist view on one login (asked for 2026-12-08, Luis:
 * "Since Dina is the owner, she should be able to use only 1 login email.
 * but she should have the option to switch from OWNER VIEW to STYLIST VIEW
 * somewhere."). Chief approved the plan the same day: the view is kept per
 * login (her phone and computer match), starts on Owner view, and Stylist
 * view only narrows what the owner sees, to her own chair, as a stylist sees
 * it. It never widens anybody, and a stylist cannot use it.
 *
 * Through the real endpoints with real sessions against Postgres. Commits ZZ
 * rows (sessions need a real user) and removes them after.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { DateTime } from 'luxon';

import { createSession } from '../api/_lib/auth.js';
import { pool } from '../api/_lib/db.js';
import appointment from '../api/staff/_routes/appointment.js';
import business from '../api/staff/_routes/business.js';
import contacts from '../api/staff/_routes/contacts.js';
import diary from '../api/staff/_routes/diary.js';
import home from '../api/staff/_routes/home.js';
import karen from '../api/staff/_routes/karen.js';
import me from '../api/staff/_routes/me.js';
import money from '../api/staff/_routes/money.js';
import profile from '../api/staff/_routes/profile.js';
import team from '../api/staff/_routes/team.js';

const url = process.env.DATABASE_URL;
const skip = url ? false : 'DATABASE_URL is not set';

async function call(route, cookie, method, path, body) {
  return new Promise((resolve) => {
    const out = {
      statusCode: 200, headers: {},
      status(c) { this.statusCode = c; return this; },
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; return this; },
      end(text) { resolve({ status: this.statusCode, body: text ? JSON.parse(text) : null }); },
    };
    route({ method, url: path, headers: { cookie, host: 'localhost' }, body }, out);
  });
}

async function sessionFor(user) {
  const res = { headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; } };
  await createSession(res, user);
  return String(res.headers['set-cookie']).split(';')[0];
}

async function cleanup(db) {
  await db.query("DELETE FROM appointments WHERE ref LIKE 'ZZOV%'");
  await db.query("DELETE FROM contacts WHERE name LIKE 'ZZ OV %'");
  await db.query("UPDATE stylists SET staff_user_id = NULL WHERE staff_user_id IN (SELECT id FROM staff_users WHERE email LIKE 'zz-ov-%')");
  await db.query("DELETE FROM stylist_services WHERE stylist_id IN (SELECT id FROM stylists WHERE slug LIKE 'zz-ov-%')");
  await db.query("DELETE FROM stylists WHERE slug LIKE 'zz-ov-%'");
  await db.query("DELETE FROM staff_sessions WHERE user_id IN (SELECT id FROM staff_users WHERE email LIKE 'zz-ov-%')");
  await db.query("DELETE FROM staff_users WHERE email LIKE 'zz-ov-%'");
}

test('an owner with a chair switches to Stylist view and back, on one login', { skip }, async () => {
  const db = pool();
  await cleanup(db);
  try {
    const { rows: [t] } = await db.query("SELECT id, timezone FROM tenants WHERE slug = 'synergy'");
    const add = async (email, name, role) => (await db.query(
      `INSERT INTO staff_users (tenant_id, email, password_hash, name, role, onboarded_at)
       VALUES ($1, $2, 'x', $3, $4, now()) RETURNING *`, [t.id, email, name, role],
    )).rows[0];
    const owner = await add('zz-ov-owner@example.com', 'ZZ OV Owner', 'owner');
    const other = await add('zz-ov-other@example.com', 'ZZ OV Other', 'stylist');
    const bare = await add('zz-ov-bare@example.com', 'ZZ OV Bare', 'owner');
    const chair = async (slug, name, userId) => (await db.query(
      `INSERT INTO stylists (tenant_id, slug, name, active, staff_user_id) VALUES ($1, $2, $3, true, $4) RETURNING id`,
      [t.id, slug, name, userId],
    )).rows[0].id;
    const ownerChair = await chair('zz-ov-owner', 'ZZ OV Owner', owner.id);
    const otherChair = await chair('zz-ov-other', 'ZZ OV Other', other.id);
    const { rows: [svc] } = await db.query('SELECT id FROM services WHERE tenant_id = $1 ORDER BY sort_order LIMIT 1', [t.id]);
    await db.query('INSERT INTO stylist_services (stylist_id, service_id) VALUES ($1, $2)', [ownerChair, svc.id]);
    // Both with a calendar connected: Appt. Book shows only those.
    await db.query(
      "UPDATE staff_users SET google_ics = 'https://calendar.google.com/calendar/ical/x/private-a/basic.ics' WHERE id = ANY($1::uuid[])",
      [[owner.id, other.id]],
    );
    const day = DateTime.now().setZone(t.timezone).plus({ days: 2 }).startOf('day');
    const book = async (ref, stylistId, name, hour) => {
      const { rows: [c] } = await db.query(
        "INSERT INTO contacts (tenant_id, name, email, phone) VALUES ($1, $2, '', '8135550100') RETURNING id", [t.id, name],
      );
      const start = day.set({ hour }).toISO();
      await db.query(
        `INSERT INTO appointments (tenant_id, ref, stylist_id, service_id, contact_id, starts_at, duration_min, buffer_min,
                                   during, guest_name, guest_email, guest_phone, manage_token, channel)
         VALUES ($1, $2, $3, $4, $5, $6::timestamptz, 60, 0, tstzrange($6::timestamptz, $6::timestamptz + interval '60 minutes'),
                 $7, '', '8135550100', $8, 'staff')`,
        [t.id, ref, stylistId, svc.id, c.id, start, name, `tok-${ref}`],
      );
      return c.id;
    };
    const ownClient = await book('ZZOV1', ownerChair, 'ZZ OV Own Client', 10);
    const otherClient = await book('ZZOV2', otherChair, 'ZZ OV Other Client', 11);
    const date = day.toISODate();
    const o = await sessionFor(owner);

    // ── Owner view, where every login starts ──
    const start = await call(me, o, 'GET', '/api/staff/me');
    assert.equal(start.status, 200);
    assert.deepEqual(start.body.user.view, { mode: 'owner', canSwitch: true });
    assert.equal(start.body.user.canManageTeam, true);
    const ownerDay = await call(diary, o, 'GET', `/api/staff/diary?date=${date}`);
    const all = ownerDay.body.appointments.map((a) => a.ref);
    assert.ok(all.includes('ZZOV1') && all.includes('ZZOV2'), 'Owner view sees the whole salon');

    // ── Stylist view: her own chair only, as a stylist sees it ──
    const links = async () => (await db.query('SELECT count(*)::int n FROM stylist_services WHERE stylist_id = $1', [ownerChair])).rows[0].n;
    const before = await links();
    const sw = await call(profile, o, 'PATCH', '/api/staff/profile', { view: 'stylist' });
    assert.equal(sw.status, 200);
    assert.equal(sw.body.view.mode, 'stylist');
    assert.equal(await links(), before, 'switching the view leaves her services alone');

    const asStylist = await call(me, o, 'GET', '/api/staff/me');
    assert.deepEqual(asStylist.body.user.view, { mode: 'stylist', canSwitch: true });
    assert.equal(asStylist.body.user.canManageTeam, false, 'the console shows a stylist\'s screens');
    assert.equal(asStylist.body.user.canAdmin, false);
    assert.equal(asStylist.body.user.role, 'owner', 'her role is not changed, only the view');
    assert.deepEqual(asStylist.body.stylists.map((s) => s.slug).filter((s) => s.startsWith('zz-ov-')), ['zz-ov-owner']);

    const mineDay = await call(diary, o, 'GET', `/api/staff/diary?date=${date}`);
    assert.deepEqual(mineDay.body.appointments.map((a) => a.ref).filter((r) => r.startsWith('ZZOV')), ['ZZOV1']);
    const list = await call(contacts, o, 'GET', '/api/staff/contacts?q=ZZ%20OV');
    assert.deepEqual(list.body.contacts.map((c) => c.name), ['ZZ OV Own Client']);
    assert.equal((await call(contacts, o, 'GET', `/api/staff/contacts?id=${ownClient}`)).status, 200);
    assert.equal((await call(contacts, o, 'GET', `/api/staff/contacts?id=${otherClient}`)).status, 404);
    assert.equal((await call(appointment, o, 'GET', '/api/staff/appointment?ref=ZZOV1')).status, 200);
    assert.equal((await call(appointment, o, 'GET', '/api/staff/appointment?ref=ZZOV2')).status, 404);
    const roster = await call(team, o, 'GET', '/api/staff/team');
    assert.equal(roster.body.roster, true, 'the Team tab is the roster, as a stylist sees it');
    const homeView = await call(home, o, 'GET', '/api/staff/home');
    assert.deepEqual(homeView.body.upcoming.map((a) => a.guestName).filter((n) => /ZZ OV/.test(n)), ['ZZ OV Own Client']);

    // Finance is her chair's too, not the salon's (Boss's first pass,
    // 2026-12-09: the owner's role let the whole salon through).
    const fin = await call(business, o, 'GET', '/api/staff/business?finance=1');
    assert.equal(fin.status, 200);
    assert.equal(fin.body.own, true, 'Stylist view: Finance shows her own chair');

    // Owner actions wait until she switches back, on the server too, not
    // only hidden on screen. Every one is refused before it changes anything.
    const refused = [
      ['Home layout', home, 'PATCH', '/api/staff/home', { layout: null }],
      ['Money settings', money, 'PATCH', '/api/staff/money', { policy: {} }],
      ['Salon settings', business, 'PATCH', '/api/staff/business', { name: 'ZZ OV' }],
      ['Team', team, 'POST', '/api/staff/team', { action: 'create', name: 'ZZ OV New', email: 'zz-ov-new@example.com' }],
      ['Karen settings', karen, 'PATCH', '/api/staff/karen', { emailOn: false }],
      ['Delete a client', contacts, 'DELETE', '/api/staff/contacts', { id: ownClient }],
      ['Delete an appointment', appointment, 'POST', '/api/staff/appointment', { ref: 'ZZOV1', action: 'delete' }],
    ];
    for (const [what, route, method, path, body] of refused) {
      const r = await call(route, o, method, path, body);
      assert.equal(r.status, 403, `${what} is refused in Stylist view`);
    }
    assert.equal((await db.query("SELECT count(*)::int n FROM appointments WHERE ref = 'ZZOV1'")).rows[0].n, 1);
    assert.equal((await db.query('SELECT count(*)::int n FROM contacts WHERE id = $1', [ownClient])).rows[0].n, 1);
    assert.equal((await db.query("SELECT count(*)::int n FROM staff_users WHERE email = 'zz-ov-new@example.com'")).rows[0].n, 0);

    // Kept on the login, not the browser: a new sign-in opens where she left it.
    const o2 = await sessionFor(owner);
    assert.equal((await call(me, o2, 'GET', '/api/staff/me')).body.user.view.mode, 'stylist');

    // ── and back ──
    assert.equal((await call(profile, o, 'PATCH', '/api/staff/profile', { view: 'owner' })).status, 200);
    const backDay = await call(diary, o, 'GET', `/api/staff/diary?date=${date}`);
    assert.ok(backDay.body.appointments.some((a) => a.ref === 'ZZOV2'), 'Owner view sees everyone again');
    assert.equal((await call(me, o, 'GET', '/api/staff/me')).body.user.canManageTeam, true);
    assert.notEqual((await call(team, o, 'GET', '/api/staff/team')).body.roster, true, 'and the whole team again');
    assert.equal((await call(business, o, 'GET', '/api/staff/business?finance=1')).body.own, false, 'and the whole salon in Finance');

    // ── who cannot switch ──
    const s = await sessionFor(other);
    const stylistMe = await call(me, s, 'GET', '/api/staff/me');
    assert.deepEqual(stylistMe.body.user.view, { mode: 'stylist', canSwitch: false });
    for (const v of ['owner', 'stylist']) {
      assert.equal((await call(profile, s, 'PATCH', '/api/staff/profile', { view: v })).status, 403, `a stylist cannot ask for ${v}`);
    }
    const stillMine = await call(diary, s, 'GET', `/api/staff/diary?date=${date}`);
    assert.deepEqual(stillMine.body.appointments.map((a) => a.ref).filter((r) => r.startsWith('ZZOV')), ['ZZOV2']);

    // An owner with no chair has no stylist side to switch to.
    const b = await sessionFor(bare);
    assert.deepEqual((await call(me, b, 'GET', '/api/staff/me')).body.user.view, { mode: 'owner', canSwitch: false });
    assert.equal((await call(profile, b, 'PATCH', '/api/staff/profile', { view: 'stylist' })).status, 400);

    // Anything else is refused, not stored.
    assert.equal((await call(profile, o, 'PATCH', '/api/staff/profile', { view: 'admin' })).status, 400);
  } finally {
    await cleanup(db);
  }
});
