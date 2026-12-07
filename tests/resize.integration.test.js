/**
 * Appt. Book: dragging an appointment's top or bottom edge (Luis, 2026-11-20,
 * ClickUp 1k58pwrdfee: "the ability to manually edit their appt calendar by
 * dragging the edges"). POST /api/staff/appointment {action: 'resize',
 * start, end} changes when the visit starts and how long it is, by the same
 * rules as a move: the stylist's hours, their other bookings, blocks, and
 * the no-overlap constraint last. A change that does not fit is refused and
 * the visit keeps its times.
 *
 * Skips without DATABASE_URL. Runs in a throwaway ZZ tenant and removes it.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { DateTime } from 'luxon';

import { createSession } from '../api/_lib/auth.js';
import { pool } from '../api/_lib/db.js';
import appointment from '../api/staff/_routes/appointment.js';

const url = process.env.DATABASE_URL;
const skip = url ? false : 'DATABASE_URL is not set';
const TZ = 'America/New_York';
const SLUG = 'zz-resize';

// A Saturday well ahead, so lead time and the horizon never interfere.
let DAY = DateTime.now().setZone(TZ).plus({ days: 20 }).startOf('day');
while (DAY.weekday !== 6) DAY = DAY.plus({ days: 1 });
const at = (h, m = 0) => DAY.set({ hour: h, minute: m });
const hhmm = (iso) => DateTime.fromJSDate(new Date(iso)).setZone(TZ).toFormat('HH:mm');

const cleanup = () => pool().query('DELETE FROM tenants WHERE slug = $1', [SLUG]);

async function setup(tz = TZ, { allDayToday = false } = {}) {
  const db = pool();
  // Ana works 9 to 3 on Saturdays, and every hour of today (for a visit
  // already under way). A cut is 60 minutes and 15 of clean-down.
  const t = (await db.query(
    `INSERT INTO tenants (slug, name, timezone) VALUES ($1, 'ZZ Resize', $2) RETURNING *`, [SLUG, tz],
  )).rows[0];
  const v = (await db.query(
    `INSERT INTO services (tenant_id, slug, name, category, duration_min, buffer_min)
     VALUES ($1, 'zz-cut', 'ZZ Cut', 'cuts', 60, 15) RETURNING id`, [t.id],
  )).rows[0].id;
  const ana = (await db.query(
    `INSERT INTO stylists (tenant_id, slug, name, service_details)
     VALUES ($1, 'zz-ana', 'ZZ Ana', '{"lunch": false}'::jsonb) RETURNING id`, [t.id],
  )).rows[0].id;
  await db.query('INSERT INTO stylist_services (stylist_id, service_id) VALUES ($1, $2)', [ana, v]);
  await db.query(
    `INSERT INTO stylist_hours (stylist_id, weekday, starts_at, ends_at) VALUES ($1, 6, '09:00', '15:00')`, [ana],
  );
  const today = DateTime.now().setZone(tz).weekday % 7;
  // A visit under way needs today's hours whatever day it is. When today is
  // a Saturday in that zone, the 9 to 3 row above would leave a visit at 4 AM
  // outside hours (Chief's run of 2026-12-04, London already Saturday).
  if (today === 6 && allDayToday) await db.query('DELETE FROM stylist_hours WHERE stylist_id = $1', [ana]);
  if (today !== 6 || allDayToday) {
    await db.query(
      `INSERT INTO stylist_hours (stylist_id, weekday, starts_at, ends_at) VALUES ($1, $2, '00:00', '23:59')`, [ana, today],
    );
  }
  const appt = async (ref, start, { mins = 60, breaks = [], status = 'booked' } = {}) => (await db.query(
    `INSERT INTO appointments (tenant_id, ref, manage_token, stylist_id, service_id, starts_at, duration_min,
                               buffer_min, breaks, during, guest_name, guest_email, channel, status)
     VALUES ($1, $2, 'zz-token-' || $2, $3, $4, $5::timestamptz, $6::int, 15, $7::jsonb,
             tstzrange($5::timestamptz, $5::timestamptz + make_interval(mins => $6::int + 15), '[)'),
             'ZZ Guest', 'zz-resize@example.com', 'staff', $8) RETURNING id`,
    [t.id, ref, ana, v, start.toISO(), mins, JSON.stringify(breaks), status],
  )).rows[0].id;
  const desk = (await db.query(
    `INSERT INTO staff_users (tenant_id, email, password_hash, name, role)
     VALUES ($1, 'zz-resize-desk@example.com', 'x', 'ZZ Desk', 'owner') RETURNING *`, [t.id],
  )).rows[0];
  const res = { headers: {}, setHeader(k, v2) { this.headers[k.toLowerCase()] = v2; } };
  await createSession(res, desk);
  const cookie = String(res.headers['set-cookie']).split(';')[0];
  return { tenant: t, appt, cookie };
}

function call(cookie, { method = 'POST', url: u = '/api/staff/appointment', body } = {}) {
  return new Promise((resolve) => {
    const out = {
      statusCode: 200, headers: {},
      status(c) { this.statusCode = c; return this; },
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; return this; },
      end(text) { resolve({ status: this.statusCode, body: text ? JSON.parse(text) : null }); },
    };
    const raw = body ? JSON.stringify(body) : '';
    const req = {
      method, url: u,
      headers: { cookie, host: 'localhost', origin: 'http://localhost', 'content-type': 'application/json' },
      body,
      async *[Symbol.asyncIterator]() { if (raw) yield Buffer.from(raw); },
    };
    appointment(req, out);
  });
}

const resize = (cookie, ref, start, end, extra = {}) => call(cookie, {
  body: { ref, action: 'resize', start: start.toISO(), end: end.toISO(), notify: false, ...extra },
});
const row = async (ref) => (await pool().query(
  `SELECT starts_at, duration_min, buffer_min, breaks, upper(during) AS ends_with_cleanup
     FROM appointments WHERE ref = $1`, [ref],
)).rows[0];

test('dragging the bottom edge down lengthens the visit, and up shortens it', { skip }, async () => {
  await cleanup();
  const { appt, cookie } = await setup();
  try {
    await appt('ZZRS1', at(10));
    const r = await resize(cookie, 'ZZRS1', at(10), at(11, 30));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.changed, true);
    let a = await row('ZZRS1');
    assert.equal(hhmm(a.starts_at), '10:00');
    assert.equal(a.duration_min, 90);
    assert.equal(hhmm(a.ends_with_cleanup), '11:45', 'the clean-down follows the new end');

    const ticket = await call(cookie, { method: 'GET', url: '/api/staff/appointment?ref=ZZRS1' });
    assert.equal(ticket.body.time, '10:00 AM');
    assert.equal(ticket.body.endTime, '11:30 AM');

    assert.equal((await resize(cookie, 'ZZRS1', at(10), at(10, 30))).status, 200);
    a = await row('ZZRS1');
    assert.equal(a.duration_min, 30);
  } finally {
    await cleanup();
  }
});

test('dragging the top edge up starts it earlier and keeps its end', { skip }, async () => {
  await cleanup();
  const { appt, cookie } = await setup();
  try {
    await appt('ZZRS2', at(10));
    const r = await resize(cookie, 'ZZRS2', at(9, 30), at(11));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.startChanged, true);
    assert.equal(r.body.notified, false, 'Just change it: nothing sent');
    const a = await row('ZZRS2');
    assert.equal(hhmm(a.starts_at), '09:30');
    assert.equal(a.duration_min, 90);
  } finally {
    await cleanup();
  }
});

test('a drag into the next booking is refused and the times stay', { skip }, async () => {
  await cleanup();
  const { appt, cookie } = await setup();
  try {
    await appt('ZZRS3', at(10));             // 10:00 to 11:00, clean-down to 11:15
    await appt('ZZRS4', at(11, 15));         // the next client at 11:15
    const r = await resize(cookie, 'ZZRS3', at(10), at(11, 15));
    assert.equal(r.status, 409);
    assert.match(r.body.error, /not free/i);
    const a = await row('ZZRS3');
    assert.equal(a.duration_min, 60, 'unchanged');
    assert.equal(hhmm(a.starts_at), '10:00');
    // And the other way: the later one's top edge cannot reach back into the first.
    assert.equal((await resize(cookie, 'ZZRS4', at(10, 45), at(12, 15))).status, 409);
    assert.equal(hhmm((await row('ZZRS4')).starts_at), '11:15');
  } finally {
    await cleanup();
  }
});

test('a drag past the stylist’s hours, or before them, is refused', { skip }, async () => {
  await cleanup();
  const { appt, cookie } = await setup();
  try {
    await appt('ZZRS5', at(14));
    assert.equal((await resize(cookie, 'ZZRS5', at(14), at(15, 30))).status, 409, 'Ana is done at 3');
    await appt('ZZRS6', at(9));
    assert.equal((await resize(cookie, 'ZZRS6', at(8, 30), at(10))).status, 409, 'Ana starts at 9');
    assert.equal((await row('ZZRS5')).duration_min, 60);
    assert.equal(hhmm((await row('ZZRS6')).starts_at), '09:00');
  } finally {
    await cleanup();
  }
});

test('nonsense is refused before anything is asked: backwards, too short, another day, a closed visit', { skip }, async () => {
  await cleanup();
  const { appt, cookie } = await setup();
  try {
    await appt('ZZRS7', at(10));
    assert.equal((await resize(cookie, 'ZZRS7', at(11), at(10))).status, 400);
    assert.equal((await resize(cookie, 'ZZRS7', at(10), at(10, 3))).status, 400, 'under 5 minutes');
    assert.equal((await resize(cookie, 'ZZRS7', at(10), at(10).plus({ minutes: 725 }))).status, 400, 'over 12 hours');
    assert.equal((await resize(cookie, 'ZZRS7', at(10).plus({ days: 1 }), at(11).plus({ days: 1 }))).status, 400, 'another day is a move');
    await appt('ZZRS8', at(12), { status: 'completed' });
    assert.equal((await resize(cookie, 'ZZRS8', at(12), at(13, 30))).status, 409);
    const unchanged = await resize(cookie, 'ZZRS7', at(10), at(11));
    assert.equal(unchanged.status, 200);
    assert.equal(unchanged.body.changed, false);
  } finally {
    await cleanup();
  }
});

test('a color keeps its processing break where it is in the day', { skip }, async () => {
  await cleanup();
  const { appt, cookie } = await setup();
  try {
    // 10:00 start, 45 working, 45 processing (10:45 to 11:30), 45 finishing.
    await appt('ZZRS9', at(10), { mins: 135, breaks: [[45, 45]] });
    const r = await resize(cookie, 'ZZRS9', at(9, 30), at(12, 30));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const a = await row('ZZRS9');
    assert.equal(hhmm(a.starts_at), '09:30');
    assert.equal(a.duration_min, 180);
    assert.deepEqual(a.breaks, [[75, 45]], 'still 10:45 to 11:30');
    // The Start cannot be dragged into the break, nor the Finish.
    assert.equal((await resize(cookie, 'ZZRS9', at(10, 45), at(12, 30))).status, 409);
    assert.equal((await resize(cookie, 'ZZRS9', at(9, 30), at(11, 30))).status, 409);
    assert.deepEqual((await row('ZZRS9')).breaks, [[75, 45]]);
  } finally {
    await cleanup();
  }
});

// Run in a salon whose clock reads the middle of the day now, so the visit
// and its new end never cross midnight, whenever the test runs.
const DAYTIME_ZONE = ['America/New_York', 'Europe/London', 'Asia/Manila', 'Pacific/Honolulu', 'Asia/Tokyo', 'America/Los_Angeles']
  .find((z) => { const h = DateTime.now().setZone(z).hour; return h >= 3 && h < 20; });

test('a visit already under way keeps its start; its end can still move', { skip }, async () => {
  const now = DateTime.now().setZone(DAYTIME_ZONE);
  await cleanup();
  const { appt, cookie } = await setup(DAYTIME_ZONE, { allDayToday: true });
  try {
    const start = now.minus({ minutes: 30 }).startOf('minute');
    await appt('ZZRSA', start);
    const early = await resize(cookie, 'ZZRSA', start.minus({ minutes: 15 }), start.plus({ minutes: 60 }));
    assert.equal(early.status, 409);
    assert.match(early.body.error, /already started/i);
    const longer = await resize(cookie, 'ZZRSA', start, start.plus({ minutes: 90 }));
    assert.equal(longer.status, 200, JSON.stringify(longer.body));
    assert.equal((await row('ZZRSA')).duration_min, 90);
    const shorter = await resize(cookie, 'ZZRSA', start, start.plus({ minutes: 45 }));
    assert.equal(shorter.status, 200);
    assert.equal((await row('ZZRSA')).duration_min, 45);
  } finally {
    await cleanup();
  }
});
