/**
 * Start, Pause and Stop on the time clock (RJ, 2026-12-11: "play pause stop
 * like ClickUp instead of manual time in time out"). Pause closes the open
 * entry and marks it paused; Start again opens a new one; Stop ends the day,
 * from running or from paused. The time is always the server's. The day's
 * worked total comes back so the button can keep counting across a pause.
 *
 * Runs on a tenant of its own (ZZ), created and removed here.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { DateTime } from 'luxon';

import { createSession } from '../api/_lib/auth.js';
import { pool } from '../api/_lib/db.js';
import { ensureSchema } from '../api/_lib/ensure-schema.js';
import clock from '../api/staff/_routes/clock.js';

const skip = process.env.DATABASE_URL ? false : 'DATABASE_URL is not set';
const TENANT = 'zz-clock-pause';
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
test('pause, resume and stop: one entry a stretch, paused only between', { skip }, async () => {
  await ensureSchema();
  const db = pool();
  await cleanup(db);
  try {
    const { t, add } = await makeSalon(db);
    const desk = await add('zz-pause@example.com', 'ZZ Pause', 'front_desk', true);
    const c = await sessionFor(desk);

    let r = await clk(c, 'GET');
    assert.deepEqual(r.body.today, { workedMin: 0, workedSec: 0, paused: null });
    assert.equal((await clk(c, 'POST', { action: 'pause' })).body.code, 'NOT_IN');

    assert.equal((await clk(c, 'POST', { action: 'in' })).status, 200);
    // Pretend the first stretch began up to 50 minutes ago, never before
    // the salon's midnight, so the day's total is known at any hour.
    const sinceMidnight = Math.floor(DateTime.now().setZone(ET).diff(DateTime.now().setZone(ET).startOf('day'), 'minutes').minutes);
    const m = Math.max(1, Math.min(50, sinceMidnight - 1));
    await db.query('UPDATE time_entries SET started_at = now() - make_interval(mins => $2::int) WHERE staff_user_id = $1', [desk.id, m]);
    r = await clk(c, 'POST', { action: 'pause' });
    assert.equal(r.status, 200);
    assert.equal(r.body.open, null);
    assert.ok(r.body.today.paused, 'paused');
    assert.equal(r.body.today.workedMin, m);
    assert.ok(r.body.today.workedSec >= m * 60 && r.body.today.workedSec < (m + 1) * 60, 'seconds agree with minutes');
    let rows = (await db.query('SELECT ended_at, ended_by FROM time_entries WHERE staff_user_id = $1', [desk.id])).rows;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].ended_by, 'pause');
    // Pausing twice does nothing more.
    assert.equal((await clk(c, 'POST', { action: 'pause' })).body.code, 'NOT_IN');

    // Start again: a new entry, no longer paused, the day's total kept.
    r = await clk(c, 'POST', { action: 'in' });
    assert.equal(r.status, 200);
    assert.ok(r.body.open);
    r = await clk(c, 'GET');
    assert.equal(r.body.today.paused, null);
    assert.equal(r.body.today.workedMin, m);

    // Stop while running ends the day.
    r = await clk(c, 'POST', { action: 'stop' });
    assert.equal(r.status, 200);
    assert.equal(r.body.open, null);
    assert.equal(r.body.today.paused, null);
    rows = (await db.query('SELECT ended_by FROM time_entries WHERE staff_user_id = $1 ORDER BY started_at', [desk.id])).rows;
    assert.deepEqual(rows.map((x) => x.ended_by), ['pause', 'stop']);
    assert.equal((await clk(c, 'POST', { action: 'stop' })).body.code, 'NOT_IN');
    assert.ok(t);
  } finally {
    await cleanup(db);
  }
});

test('stop while paused ends the day without adding time; a pause from yesterday is not paused', { skip }, async () => {
  await ensureSchema();
  const db = pool();
  await cleanup(db);
  try {
    const { t, add } = await makeSalon(db);
    const desk = await add('zz-pause2@example.com', 'ZZ Pause Two', 'front_desk', true);
    const c = await sessionFor(desk);

    await clk(c, 'POST', { action: 'in' });
    await db.query("UPDATE time_entries SET started_at = now() - interval '1 minute' WHERE staff_user_id = $1", [desk.id]);
    await clk(c, 'POST', { action: 'pause' });
    const before = (await db.query('SELECT ended_at FROM time_entries WHERE staff_user_id = $1', [desk.id])).rows[0].ended_at;
    const r = await clk(c, 'POST', { action: 'stop' });
    assert.equal(r.status, 200);
    assert.equal(r.body.today.paused, null);
    const after = (await db.query('SELECT ended_at, ended_by FROM time_entries WHERE staff_user_id = $1', [desk.id])).rows[0];
    assert.equal(after.ended_by, 'stop');
    assert.equal(after.ended_at.getTime(), before.getTime());

    // Yesterday's pause, never stopped: today starts fresh.
    const y = DateTime.now().setZone(ET).minus({ days: 1 }).set({ hour: 10, minute: 0 });
    const desk2 = await add('zz-pause3@example.com', 'ZZ Pause Three', 'front_desk', true);
    await db.query(
      `INSERT INTO time_entries (tenant_id, staff_user_id, staff_name, started_at, ended_at, ended_by)
       VALUES ($1, $2, $3, $4, $5, 'pause')`,
      [t.id, desk2.id, desk2.name, y.toJSDate(), y.plus({ hours: 2 }).toJSDate()]);
    const c2 = await sessionFor(desk2);
    const g = await clk(c2, 'GET');
    assert.deepEqual(g.body.today, { workedMin: 0, workedSec: 0, paused: null });
    assert.equal((await clk(c2, 'POST', { action: 'stop' })).body.code, 'NOT_IN');

    // The old 'out' still stops, for a tab opened before this change.
    await clk(c2, 'POST', { action: 'in' });
    assert.equal((await clk(c2, 'POST', { action: 'out' })).status, 200);
  } finally {
    await cleanup(db);
  }
});
