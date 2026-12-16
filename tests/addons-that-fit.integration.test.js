/**
 * Karen offers only the add-ons there is time for (Sydaria, 2026-12-15:
 * "that time slot only had time for a women's haircut so all additional
 * services should not be an option to add on. Karen should know that").
 *
 * GET /api/staff/availability?...&fits=a,b[&at=675] answers which of those
 * services could join the visit and still fit that day (at that minute),
 * by the same engine that offers the times.
 *
 * Skips without DATABASE_URL. Runs in a throwaway ZZ tenant and removes it.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { DateTime } from 'luxon';

import { createSession } from '../api/_lib/auth.js';
import { pool } from '../api/_lib/db.js';
import availability from '../api/staff/_routes/availability.js';

const url = process.env.DATABASE_URL;
const skip = url ? false : 'DATABASE_URL is not set';
const TZ = 'America/New_York';

let DAY = DateTime.now().setZone(TZ).plus({ days: 20 }).startOf('day');
while (DAY.weekday !== 6) DAY = DAY.plus({ days: 1 });

const cleanup = () => pool().query("DELETE FROM tenants WHERE slug = 'zz-addons'");

async function setup() {
  const db = pool();
  const t = (await db.query(
    "INSERT INTO tenants (slug, name, timezone) VALUES ('zz-addons', 'ZZ Addons', $1) RETURNING id", [TZ],
  )).rows[0].id;
  const svc = {};
  for (const [slug, cat, min] of [['zz-cut', 'cuts', 45], ['zz-trim', 'cuts', 15], ['zz-gloss', 'color', 30], ['zz-balayage', 'color', 180]]) {
    svc[slug] = (await db.query(
      `INSERT INTO services (tenant_id, slug, name, category, duration_min, buffer_min)
       VALUES ($1, $2, $2, $3, $4, 0) RETURNING id`, [t, slug, cat, min],
    )).rows[0].id;
  }
  const chair = {};
  // Ann does everything; Bea only the cut and the trim. Saturdays 9 to 3, no lunch held back.
  for (const [slug, does] of [['zz-ann', Object.keys(svc)], ['zz-bea', ['zz-cut', 'zz-trim']]]) {
    chair[slug] = (await db.query(
      `INSERT INTO stylists (tenant_id, slug, name, service_details) VALUES ($1, $2, $2, '{"lunch": false}') RETURNING id`, [t, slug],
    )).rows[0].id;
    for (const s of does) await db.query('INSERT INTO stylist_services (stylist_id, service_id) VALUES ($1, $2)', [chair[slug], svc[s]]);
    await db.query("INSERT INTO stylist_hours (stylist_id, weekday, starts_at, ends_at) VALUES ($1, 6, '09:00', '15:00')", [chair[slug]]);
  }
  // Ann is taken from 12:15 on: at 11:15 there is exactly an hour.
  const from = DAY.set({ hour: 12, minute: 15 });
  await db.query(
    "INSERT INTO time_off (tenant_id, stylist_id, during, reason) VALUES ($1, $2, tstzrange($3, $4), 'ZZ')",
    [t, chair['zz-ann'], from.toISO(), DAY.set({ hour: 15 }).toISO()],
  );
  const owner = (await db.query(
    `INSERT INTO staff_users (tenant_id, email, password_hash, name, role, onboarded_at)
     VALUES ($1, 'zz-addons-owner@example.com', 'x', 'ZZ Owner', 'owner', now()) RETURNING *`, [t],
  )).rows[0];
  const made = { headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; } };
  await createSession(made, owner);
  const cookie = String(made.headers['set-cookie']).split(';')[0];
  return async (params) => {
    const res = {
      statusCode: 200, headers: {}, body: '',
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
      status(c) { this.statusCode = c; return this; },
      end(b) { this.body = b || ''; return this; },
      json(b) { this.body = JSON.stringify(b); return this; },
    };
    await availability({
      method: 'GET', headers: { cookie, host: 'localhost' },
      url: `/api/staff/availability?${new URLSearchParams({ date: DAY.toISODate(), service: 'zz-cut', ...params })}`,
    }, res);
    return { status: res.statusCode, ...JSON.parse(res.body) };
  };
}

const ALL = 'zz-trim,zz-gloss,zz-balayage';
const AT = String(11 * 60 + 15);

test('only the add-ons that still fit at that time are named', { skip }, async () => {
  await cleanup();
  const ask = await setup();
  try {
    // An hour free, the cut takes 45: the 15-minute trim fits to the minute.
    assert.deepEqual((await ask({ stylist: 'zz-ann', fits: ALL, at: AT })).fits, ['zz-trim']);
    // With the trim on the visit too, nothing more fits.
    assert.deepEqual((await ask({ stylist: 'zz-ann', with: 'zz-trim', fits: 'zz-gloss,zz-balayage', at: AT })).fits, []);
    // At 9 the morning is open: 45 + 180 ends at 12:45, past 12:15, the gloss is fine.
    assert.deepEqual((await ask({ stylist: 'zz-ann', fits: ALL, at: '540' })).fits, ['zz-trim', 'zz-gloss']);
  } finally { await cleanup(); }
});

test('with no time yet, what fits somewhere that day; with anyone, whoever does both', { skip }, async () => {
  await cleanup();
  const ask = await setup();
  try {
    assert.deepEqual((await ask({ stylist: 'zz-ann', fits: ALL })).fits, ['zz-trim', 'zz-gloss']);
    // Bea is free at 1 PM but does no color, so first available has only the trim then.
    assert.deepEqual((await ask({ stylist: 'any', fits: ALL, at: '780' })).fits, ['zz-trim']);
  } finally { await cleanup(); }
});

test('not asked, nothing about add-ons is answered and the times are as before', { skip }, async () => {
  await cleanup();
  const ask = await setup();
  try {
    const plain = await ask({ stylist: 'zz-ann' });
    assert.equal('fits' in plain, false);
    const asked = await ask({ stylist: 'zz-ann', fits: ALL, at: AT });
    assert.deepEqual(asked.days, plain.days);
    assert.deepEqual(asked.open, plain.open);
    // One day only, and a real minute of it.
    assert.equal((await ask({ stylist: 'zz-ann', fits: ALL, to: DAY.plus({ days: 2 }).toISODate() })).status, 400);
    assert.equal((await ask({ stylist: 'zz-ann', fits: ALL, at: 'noon' })).status, 400);
  } finally { await cleanup(); }
});
