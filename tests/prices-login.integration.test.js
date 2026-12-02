/**
 * No service prices for a stylist until they have a login (Luis via Chief,
 * 2026-12-02: "Nothing gets set up for a stylist (no no-show/late-cancel fee
 * and no service prices) until that stylist is in the SynergyApp system").
 * A chair with no login books at the menu's own price, never one typed for
 * it; its prices are not kept when saved; and Karen will not set them.
 * A chair with a login books at its own prices, as before.
 *
 * Runs in a throwaway ZZ tenant and removes it.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { DateTime } from 'luxon';

import { createBooking } from '../api/_lib/booking.js';
import { pool } from '../api/_lib/db.js';
import { checkChange } from '../api/_lib/karen-changes.js';
import { syncStandalone } from '../api/_lib/roster.js';

const skip = process.env.DATABASE_URL ? false : 'DATABASE_URL is not set';
const TZ = 'America/New_York';
let DAY = DateTime.now().setZone(TZ).plus({ days: 20 }).startOf('day');
while (DAY.weekday !== 3) DAY = DAY.plus({ days: 1 });

const cleanup = () => pool().query("DELETE FROM tenants WHERE slug = 'zz-plog'");

// Prices typed the old way (a kind's) and the new way (a service's own).
const TYPED = { lunch: false, cuts: { on: true, price: 50, duration: 45 }, items: { 'zz-pcut': { on: true, price: 55 } } };

async function setup(db) {
  const t = (await db.query(
    "INSERT INTO tenants (slug, name, timezone) VALUES ('zz-plog', 'ZZ Price Login', $1) RETURNING id, slug, name, timezone",
    [TZ],
  )).rows[0];
  // The menu has no price of its own, as the salon's has none today.
  await db.query(
    `INSERT INTO services (tenant_id, slug, name, category, duration_min, buffer_min)
     VALUES ($1, 'zz-pcut', 'ZZ Price Cut', 'cuts', 60, 0)`, [t.id],
  );
  // First names nobody else has, so no login is matched to a chair by name.
  const login = async (email, name, role) => (await db.query(
    `INSERT INTO staff_users (tenant_id, email, password_hash, name, role, onboarded_at, status)
     VALUES ($1, $2, 'x', $3, $4, now(), 'active') RETURNING id, tenant_id, name, role, email`, [t.id, email, name, role],
  )).rows[0];
  const owner = await login('zz-plog-owner@example.com', 'Zzowner Plog', 'owner');
  const withLogin = await login('zz-plog-kim@example.com', 'Zzkim Plog', 'stylist');
  await db.query('UPDATE staff_users SET services = $2::jsonb WHERE id = $1', [withLogin.id, JSON.stringify({ ...TYPED, items: { 'zz-pcut': { on: true, price: 60 } } })]);
  const none = (await db.query(
    `INSERT INTO stylists (tenant_id, slug, name, service_details) VALUES ($1, 'zz-plog-none', 'Zznone Plog', $2::jsonb) RETURNING id`,
    [t.id, JSON.stringify(TYPED)],
  )).rows[0].id;
  const kim = (await db.query(
    `INSERT INTO stylists (tenant_id, slug, name, staff_user_id) VALUES ($1, 'zz-plog-kim', 'Zzkim Plog', $2) RETURNING id`,
    [t.id, withLogin.id],
  )).rows[0].id;
  for (const st of [none, kim]) {
    await db.query('INSERT INTO stylist_services (stylist_id, service_id) SELECT $1, id FROM services WHERE tenant_id = $2', [st, t.id]);
    await db.query("INSERT INTO stylist_hours (stylist_id, weekday, starts_at, ends_at) VALUES ($1, 3, '09:00', '17:00')", [st]);
  }
  return { tenant: t, owner, none, kim };
}

async function book(db, tenant, stylistSlug, hour) {
  const c = await db.connect();
  try {
    await c.query('BEGIN');
    const b = await createBooking(c, tenant, {
      serviceSlug: 'zz-pcut', stylistSlug, start: DAY.set({ hour }).toISO(),
      guestName: `ZZ Plog ${hour}`, guestPhone: `81355501${hour}`, channel: 'staff', minLeadMin: 0,
    });
    await c.query('COMMIT');
    return (await db.query('SELECT price_cents, duration_min FROM appointments WHERE ref = $1', [b.ref])).rows[0];
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}

test('a chair with no login books with no price of its own; one with a login keeps its prices', { skip }, async () => {
  await cleanup();
  const db = pool();
  try {
    const { tenant } = await setup(db);
    const none = await book(db, tenant, 'zz-plog-none', 9);
    assert.equal(none.price_cents, null, 'its typed $55 is not used: no prices until a login');
    assert.equal(none.duration_min, 45, 'its own minutes still time the visit');
    const kim = await book(db, tenant, 'zz-plog-kim', 11);
    assert.equal(kim.price_cents, 6000, 'a stylist with a login books at their own price');
  } finally {
    await cleanup();
  }
});

test("a chair with no login: prices sent with its services are not kept, and Karen won't set one", { skip }, async () => {
  await cleanup();
  const db = pool();
  try {
    const { tenant, owner, none } = await setup(db);
    const c = await db.connect();
    try {
      await c.query('BEGIN');
      await syncStandalone(c, tenant.id, none, { services: { ...TYPED, noShowFee: 25 } });
      await c.query('COMMIT');
    } finally { c.release(); }
    const { rows: [st] } = await db.query('SELECT service_details, noshow_fee_cents FROM stylists WHERE id = $1', [none]);
    assert.doesNotMatch(JSON.stringify(st.service_details), /"price"|noShowFee/, 'no price and no fee kept');
    assert.equal(st.service_details.cuts.duration, 45, 'the rest is kept');
    assert.equal(st.noshow_fee_cents, null);

    const asOwner = { tenant, user: owner };
    const refused = await checkChange(asOwner, { type: 'service', stylist: 'zz-plog-none', changes: [{ service: 'zz-pcut', price: 40 }] });
    assert.match(refused.error || '', /no prices until they have a login/);
    const minutes = await checkChange(asOwner, { type: 'service', stylist: 'zz-plog-none', changes: [{ service: 'zz-pcut', minutes: 50 }] });
    assert.ok(!minutes.error, `minutes are still theirs to set: ${JSON.stringify(minutes)}`);
  } finally {
    await cleanup();
    await pool().end().catch(() => {});
    globalThis.__synergyPool = undefined;
  }
});
