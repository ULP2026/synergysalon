/**
 * "Hey, is this a no-show?" (Luis, 2026-12-01): once the grace minutes have
 * passed since a visit's start and nobody has checked them in, Appt. Book
 * and Home say so. The server gives the minutes (the policy's grace, else
 * 20) and Home's list of today's visits that may be no-shows; the console
 * draws them. Nothing is marked or charged by it: a person marks a no-show,
 * and the stylist decides the fee.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { DateTime } from 'luxon';

import { createSession } from '../api/_lib/auth.js';
import { pool } from '../api/_lib/db.js';
import { ensureSchema } from '../api/_lib/ensure-schema.js';
import { setGoogleReaderForTests } from '../api/_lib/google-busy.js';
import diary from '../api/staff/_routes/diary.js';
import home from '../api/staff/_routes/home.js';

const skip = process.env.DATABASE_URL ? false : 'DATABASE_URL is not set';
// A salon whose clock reads 1 AM or later, so every visit below (up to 45
// minutes ago) is today's, whenever the test runs. In New York between
// midnight and 12:45 AM the late visit was yesterday's and Home listed none
// (Chief, 2026-12-04).
const TZ = ['America/New_York', 'Europe/London', 'Asia/Tokyo', 'Pacific/Honolulu']
  .find((z) => DateTime.now().setZone(z).hour >= 1);

const cleanup = () => pool().query("DELETE FROM tenants WHERE slug = 'zz-nsalert'");

function get(route, url, cookie) {
  return new Promise((resolve) => {
    const out = {
      statusCode: 200, headers: {},
      status(c) { this.statusCode = c; return this; },
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; return this; },
      end(text) { resolve({ status: this.statusCode, body: text ? JSON.parse(text) : null }); },
    };
    route({ method: 'GET', url, headers: { cookie } }, out);
  });
}

test('Appt. Book and Home say "Is this a no-show?" after the grace minutes, only for visits nobody checked in', { skip }, async () => {
  await ensureSchema();
  await cleanup();
  setGoogleReaderForTests(async () => []);
  const db = pool();
  try {
    const { rows: [t] } = await db.query(
      `INSERT INTO tenants (slug, name, timezone) VALUES ('zz-nsalert', 'ZZ Alert', $1) RETURNING id`, [TZ]);
    const { rows: [v] } = await db.query(
      `INSERT INTO services (tenant_id, slug, name, category, duration_min, buffer_min)
       VALUES ($1, 'zz-cut', 'ZZ Cut', 'cuts', 60, 0) RETURNING id`, [t.id]);
    const { rows: [owner] } = await db.query(
      `INSERT INTO staff_users (tenant_id, email, password_hash, name, role, onboarded_at)
       VALUES ($1, 'zz-nsalert-owner@example.com', 'x', 'ZZ Alert Owner', 'owner', now()) RETURNING *`, [t.id]);
    const { rows: [s] } = await db.query(
      "INSERT INTO stylists (tenant_id, slug, name) VALUES ($1, 'zz-nsalert-st', 'ZZ Alert Stylist') RETURNING id", [t.id]);
    let n = 0;
    const visit = async (minsAgo, { status = 'booked', checkedIn = false } = {}) => {
      n += 1;
      const ref = `ZZNSA${n}${String(Date.now()).slice(-4)}`.slice(0, 12);
      await db.query(
        `INSERT INTO appointments (tenant_id, ref, stylist_id, service_id, starts_at, duration_min, buffer_min, during,
                                   guest_name, guest_phone, manage_token, status, checked_in_at, channel)
         VALUES ($1::uuid, $2::text, $3::uuid, $4::uuid, now() - make_interval(mins => $5::int), 4, 0,
                 tstzrange(now() - make_interval(mins => $5::int), now() - make_interval(mins => $5::int) + interval '4 minutes', '[)'),
                 $6::text, '8135550101', $7::text, $8::appointment_status, $9::timestamptz, 'staff')`,
        [t.id, ref, s.id, v.id, minsAgo, `ZZ Alert ${n}`, `tok-${ref}`, status, checkedIn ? new Date() : null]);
      return ref;
    };
    const late = await visit(25);
    await visit(10);
    await visit(30, { checkedIn: true });
    await visit(40, { status: 'no_show' });
    await visit(45, { status: 'completed' });

    const res = { headers: {}, setHeader(k, val) { this.headers[k.toLowerCase()] = val; } };
    await createSession(res, owner);
    const cookie = String(res.headers['set-cookie']).split(';')[0];
    const today = DateTime.now().setZone(TZ).toISODate();

    const day = await get(diary, `/api/staff/diary?date=${today}`, cookie);
    assert.equal(day.status, 200, JSON.stringify(day.body));
    assert.equal(day.body.noShowAfterMin, 20, 'no policy: 20 minutes');

    const h = await get(home, '/api/staff/home', cookie);
    assert.equal(h.status, 200, JSON.stringify(h.body));
    assert.deepEqual(h.body.noShows.map((x) => x.ref), [late], 'only the one 25 minutes in, not checked in');
    assert.equal(h.body.noShows[0].guestName, 'ZZ Alert 1');
    assert.equal(h.body.noShowAfterMin, 20);

    // The salon's own grace minutes, whether or not fees are switched on.
    await db.query('UPDATE tenants SET noshow_policy = $2::jsonb WHERE id = $1::uuid', [t.id, JSON.stringify({ on: false, graceMin: 30 })]);
    assert.equal((await get(diary, `/api/staff/diary?date=${today}`, cookie)).body.noShowAfterMin, 30);
    assert.deepEqual((await get(home, '/api/staff/home', cookie)).body.noShows, [], '25 minutes is inside 30');
  } finally {
    await cleanup();
  }
});
