/**
 * The time clock through its real handler (RJ, 2026-12-11: "we need just to
 * record"): clock in and out at the server's time, one open entry a person
 * (the database's rule, raced here), the owner's week, fixes and missed
 * entries with a reason and a kept history, a removed person's hours, the
 * CSV, and the "Uses the time clock" switch on the team update.
 *
 * Runs on a tenant of its own (ZZ), created and removed here.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { DateTime } from 'luxon';

import { createSession } from '../api/_lib/auth.js';
import { TEAM_ADMIN_EMAILS } from '../api/_lib/config.js';
import { pool } from '../api/_lib/db.js';
import { ensureSchema } from '../api/_lib/ensure-schema.js';
import clock from '../api/staff/_routes/clock.js';
import team from '../api/staff/_routes/team.js';

const skip = process.env.DATABASE_URL ? false : 'DATABASE_URL is not set';
const TENANT = 'zz-clock';
const ET = 'America/New_York';

function call(handler, url, cookie, method, body) {
  return new Promise((resolve) => {
    const out = {
      statusCode: 200, headers: {}, chunks: '',
      status(c) { this.statusCode = c; return this; },
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; return this; },
      end(text) {
        const type = String(this.headers['content-type'] || '');
        resolve({ status: this.statusCode, headers: this.headers,
          body: type.includes('json') && text ? JSON.parse(text) : (text ?? null) });
      },
    };
    handler({ method, url, headers: { cookie, host: 'localhost' }, body }, out);
  });
}
const clk = (c, method, body, url = '/api/staff/clock') => call(clock, url, c, method, body);
const teamCall = (c, b) => call(team, '/api/staff/team', c, 'POST', b);

async function sessionFor(user) {
  const res = { headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; } };
  await createSession(res, user);
  return String(res.headers['set-cookie']).split(';')[0];
}
async function cleanup(db) {
  const t = `(SELECT id FROM tenants WHERE slug = '${TENANT}')`;
  await db.query(`DELETE FROM time_entry_changes WHERE tenant_id IN ${t}`);
  await db.query(`DELETE FROM time_entries WHERE tenant_id IN ${t}`);
  await db.query(`DELETE FROM stylist_hours WHERE stylist_id IN (SELECT id FROM stylists WHERE tenant_id IN ${t})`);
  await db.query(`DELETE FROM stylist_services WHERE stylist_id IN (SELECT id FROM stylists WHERE tenant_id IN ${t})`);
  await db.query(`DELETE FROM stylists WHERE tenant_id IN ${t}`);
  await db.query(`DELETE FROM staff_sessions WHERE user_id IN (SELECT id FROM staff_users WHERE tenant_id IN ${t})`);
  await db.query(`DELETE FROM staff_users WHERE tenant_id IN ${t}`);
  await db.query(`DELETE FROM tenants WHERE slug = '${TENANT}'`);
}
async function makeSalon(db) {
  const { rows: [t] } = await db.query(
    "INSERT INTO tenants (slug, name, timezone) VALUES ($1::text, 'ZZ Clock', 'America/New_York') RETURNING *", [TENANT]);
  const add = async (email, name, role, timeClock = false) => (await db.query(
    `INSERT INTO staff_users (tenant_id, email, password_hash, name, role, onboarded_at, phone, time_clock)
     VALUES ($1, $2, 'x', $3, $4, now(), '8135550100', $5) RETURNING *`,
    [t.id, email, name, role, timeClock])).rows[0];
  return { t, add };
}
const local = (iso) => DateTime.fromISO(iso, { zone: ET }).toJSDate();
async function entry(db, t, u, startIso, endIso) {
  return (await db.query(
    `INSERT INTO time_entries (tenant_id, staff_user_id, staff_name, started_at, ended_at)
     VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [t.id, u.id, u.name, local(startIso), endIso ? local(endIso) : null])).rows[0];
}

test('clock in and out: server time, one open entry, switched off refuses in but never out', { skip }, async () => {
  await ensureSchema();
  const db = pool();
  await cleanup(db);
  try {
    const { add } = await makeSalon(db);
    const desk = await add('zz-desk@example.com', 'ZZ Desk', 'front_desk');
    const c = await sessionFor(desk);

    let r = await clk(c, 'GET');
    assert.equal(r.status, 200);
    assert.equal(r.body.enabled, false);
    r = await clk(c, 'POST', { action: 'in' });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'CLOCK_OFF');

    await db.query('UPDATE staff_users SET time_clock = true WHERE id = $1', [desk.id]);
    const before = Date.now();
    // A time sent by the browser is ignored: the server's clock decides.
    r = await clk(c, 'POST', { action: 'in', at: '2020-01-01T00:00:00Z' });
    assert.equal(r.status, 200);
    assert.ok(Math.abs(new Date(r.body.open.startedAt).getTime() - before) < 60_000);

    r = await clk(c, 'POST', { action: 'in' });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'ALREADY_IN');

    r = await clk(c, 'GET');
    assert.equal(r.body.enabled, true);
    assert.ok(r.body.open);
    assert.equal(r.body.week.totalMin, 0);

    // Switched off while clocked in: still allowed to clock out.
    await db.query('UPDATE staff_users SET time_clock = false WHERE id = $1', [desk.id]);
    r = await clk(c, 'POST', { action: 'out' });
    assert.equal(r.status, 200);
    assert.equal(r.body.open, null);
    r = await clk(c, 'POST', { action: 'out' });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'NOT_IN');

    // Two devices at once: exactly one opens.
    await db.query('UPDATE staff_users SET time_clock = true WHERE id = $1', [desk.id]);
    const both = await Promise.all([clk(c, 'POST', { action: 'in' }), clk(c, 'POST', { action: 'in' })]);
    assert.deepEqual(both.map((x) => x.status).sort(), [200, 409]);
    const { rows } = await db.query('SELECT count(*)::int AS n FROM time_entries WHERE staff_user_id = $1 AND ended_at IS NULL', [desk.id]);
    assert.equal(rows[0].n, 1);
    r = await clk(c, 'POST', { action: 'nap' });
    assert.equal(r.status, 400);
  } finally {
    await cleanup(db);
  }
});

test('the owner reads the week, fixes and adds entries with a reason, and every change is kept', { skip }, async () => {
  await ensureSchema();
  const db = pool();
  await cleanup(db);
  try {
    const { t, add } = await makeSalon(db);
    const owner = await add('zz-owner@example.com', 'ZZ Owner', 'owner');
    const desk = await add('zz-desk@example.com', 'ZZ Desk', 'front_desk', true);
    const sty = await add('zz-sty@example.com', 'ZZ Stylist', 'stylist');
    const co = await sessionFor(owner);
    const cs = await sessionFor(sty);
    const e1 = await entry(db, t, desk, '2026-12-08T09:00', '2026-12-08T17:30');
    const e2 = await entry(db, t, desk, '2026-12-09T09:00', null);

    // A stylist sees only their own; the team week and fixes are the owner's.
    assert.equal((await clk(cs, 'GET', null, '/api/staff/clock?team=1&week=2026-12-08')).status, 403);
    assert.equal((await clk(cs, 'PATCH', { id: e1.id, date: '2026-12-08', start: '09:00', end: '17:00', reason: 'x' })).status, 403);

    let r = await clk(co, 'GET', null, '/api/staff/clock?team=1&week=2026-12-08');
    assert.equal(r.status, 200);
    assert.equal(r.body.week.key, '2026-12-07');
    const p = r.body.people.find((x) => x.staffUserId === desk.id);
    assert.equal(p.totalMin, 510);
    assert.equal(p.openCount, 1);
    assert.equal(p.entries.length, 2);
    assert.ok(r.body.team.some((m) => m.id === desk.id));

    // Fix: a reason is required; end after start; never in the future.
    const fix = (b) => clk(co, 'PATCH', { id: e1.id, date: '2026-12-08', ...b });
    assert.equal((await fix({ start: '09:00', end: '17:00' })).status, 400);
    assert.equal((await fix({ start: '09:00', end: '08:00', reason: 'r' })).status, 400);
    const tomorrow = DateTime.now().setZone(ET).plus({ days: 1 }).toISODate();
    assert.equal((await clk(co, 'PATCH', { id: e1.id, date: tomorrow, start: '09:00', end: '10:00', reason: 'r' })).status, 400);
    r = await fix({ start: '09:00', end: '17:00', reason: 'Left at 5, forgot to clock out' });
    assert.equal(r.status, 200);
    const { rows: ch } = await db.query('SELECT * FROM time_entry_changes WHERE entry_id = $1', [e1.id]);
    assert.equal(ch.length, 1);
    assert.equal(ch[0].changed_by_name, 'ZZ Owner');
    assert.equal(ch[0].old_end.toISOString(), local('2026-12-08T17:30').toISOString());
    assert.equal(ch[0].new_end.toISOString(), local('2026-12-08T17:00').toISOString());

    // Closing the open entry, across midnight with endDate.
    r = await clk(co, 'PATCH', { id: e2.id, date: '2026-12-09', start: '09:00', end: '01:00', endDate: '2026-12-10', reason: 'Late close' });
    assert.equal(r.status, 200);
    assert.equal(r.body.entry.minutes, 16 * 60);

    // Add a missed entry; one that overlaps is refused.
    r = await clk(co, 'PATCH', { staffUserId: desk.id, date: '2026-12-08', start: '16:00', end: '18:00', reason: 'r' });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'OVERLAP');
    r = await clk(co, 'PATCH', { staffUserId: desk.id, date: '2026-12-10', start: '09:00', end: '09:30', reason: 'Paper sign-in sheet' });
    assert.equal(r.status, 200);
    assert.equal(r.body.entry.source, 'owner');
    const { rows: added } = await db.query('SELECT * FROM time_entry_changes WHERE entry_id = $1', [r.body.entry.id]);
    assert.equal(added[0].old_start, null);

    // History rides on the team week.
    r = await clk(co, 'GET', null, '/api/staff/clock?team=1&week=2026-12-08');
    const fixed = r.body.people.find((x) => x.staffUserId === desk.id).entries.find((e) => e.id === e1.id);
    assert.equal(fixed.history.length, 1);
    assert.equal(fixed.history[0].reason, 'Left at 5, forgot to clock out');

    // The CSV.
    r = await clk(co, 'GET', null, '/api/staff/clock?team=1&week=2026-12-08&csv=1');
    assert.equal(r.status, 200);
    assert.match(r.headers['content-type'], /text\/csv/);
    assert.match(r.headers['content-disposition'], /time-clock-2026-12-07\.csv/);
    assert.ok(r.body.startsWith('﻿Person,Date,In,Out'));
    assert.match(r.body, /ZZ Desk,Total,,,/);

    // Their own week shows their entries, with a fixed one marked.
    const cd = await sessionFor(desk);
    r = await clk(cd, 'GET', null, '/api/staff/clock?week=2026-12-08');
    assert.equal(r.body.week.entries.find((e) => e.id === e1.id).fixed, true);
  } finally {
    await cleanup(db);
  }
});

test('a forgotten clock-out closed the next morning is recorded as it is, and marked for the owner', { skip }, async () => {
  await ensureSchema();
  const db = pool();
  await cleanup(db);
  try {
    const { t, add } = await makeSalon(db);
    const owner = await add('zz-owner@example.com', 'ZZ Owner', 'owner');
    const desk = await add('zz-desk@example.com', 'ZZ Desk', 'front_desk', true);
    const yesterday = DateTime.now().setZone(ET).minus({ days: 1 }).toISODate();
    await entry(db, t, desk, `${yesterday}T09:00`, null);
    const cd = await sessionFor(desk);
    let r = await clk(cd, 'GET');
    assert.equal(r.body.open.stale, true);
    // Tomorrow morning: Clock in is refused while yesterday is open; clocking out closes it.
    assert.equal((await clk(cd, 'POST', { action: 'in' })).body.code, 'ALREADY_IN');
    assert.equal((await clk(cd, 'POST', { action: 'out' })).status, 200);
    assert.equal((await clk(cd, 'POST', { action: 'in' })).status, 200);
    r = await clk(await sessionFor(owner), 'GET', null, `/api/staff/clock?team=1&week=${yesterday}`);
    const e = r.body.people.find((p) => p.staffUserId === desk.id).entries.find((x) => x.day === yesterday);
    assert.equal(e.overnight, true);
    assert.ok(e.minutes >= 15 * 60);
    r = await clk(await sessionFor(owner), 'GET', null, `/api/staff/clock?team=1&week=${yesterday}&csv=1`);
    assert.match(r.body, /Ran past midnight/);
  } finally {
    await cleanup(db);
  }
});

test('a removed person keeps their hours under their stored name', { skip }, async () => {
  await ensureSchema();
  const db = pool();
  await cleanup(db);
  try {
    const { t, add } = await makeSalon(db);
    const owner = await add('zz-owner@example.com', 'ZZ Owner', 'owner');
    const gone = await add('zz-gone@example.com', 'ZZ Gone', 'front_desk', true);
    await entry(db, t, gone, '2026-12-08T09:00', '2026-12-08T13:00');
    await db.query('DELETE FROM staff_users WHERE id = $1', [gone.id]);
    const r = await clk(await sessionFor(owner), 'GET', null, '/api/staff/clock?team=1&week=2026-12-08');
    const p = r.body.people.find((x) => x.staffUserId === gone.id);
    assert.equal(p.name, 'ZZ Gone');
    assert.equal(p.onTeam, false);
    assert.equal(p.totalMin, 240);
    assert.ok(!r.body.team.some((m) => m.id === gone.id));
  } finally {
    await cleanup(db);
  }
});

test('"Uses the time clock" is the owner\'s switch, never the agency\'s', { skip }, async () => {
  await ensureSchema();
  const db = pool();
  await cleanup(db);
  try {
    const { add } = await makeSalon(db);
    const owner = await add('zz-owner@example.com', 'ZZ Owner', 'owner');
    const desk = await add('zz-desk@example.com', 'ZZ Desk', 'front_desk');
    const agency = await add(TEAM_ADMIN_EMAILS[0], 'ZZ Agency', 'admin');
    const co = await sessionFor(owner);
    let r = await teamCall(co, { id: desk.id, action: 'update', timeClock: true });
    assert.equal(r.status, 200);
    assert.equal((await db.query('SELECT time_clock FROM staff_users WHERE id = $1', [desk.id])).rows[0].time_clock, true);
    assert.equal((await teamCall(co, { id: desk.id, action: 'update', timeClock: 'yes' })).status, 400);
    r = await teamCall(co, { id: agency.id, action: 'update', timeClock: true });
    assert.equal(r.status, 400);
    const cd = await sessionFor(desk);
    assert.equal((await teamCall(cd, { id: desk.id, action: 'update', timeClock: false })).status, 403);
    r = await call(team, '/api/staff/team', co, 'GET');
    assert.equal(r.body.members.find((m) => m.id === desk.id).timeClock, true);
    // The agency login never clocks, even if marked by hand.
    await db.query('UPDATE staff_users SET time_clock = true WHERE id = $1', [agency.id]);
    const ca = await sessionFor(agency);
    assert.equal((await clk(ca, 'GET')).body.enabled, false);
    assert.equal((await clk(ca, 'POST', { action: 'in' })).status, 403);
  } finally {
    await cleanup(db);
  }
});
