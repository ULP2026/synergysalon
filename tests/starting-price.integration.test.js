/**
 * Starting prices for clients, through the real endpoints (ClickUp
 * 1k58pwrdan3): off until the salon's owner switches them on, the lowest
 * bookable stylist's price, per hour where the owner says so, and never
 * another salon's. ZZ salons and people only, removed afterwards.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { createSession } from '../api/_lib/auth.js';
import { pool } from '../api/_lib/db.js';
import { ensureSchema } from '../api/_lib/ensure-schema.js';
import services from '../api/services.js';
import business from '../api/staff/_routes/business.js';

const skip = process.env.DATABASE_URL ? false : 'DATABASE_URL is not set';

function call(route, method, { cookie = '', body, url = '/x' } = {}) {
  return new Promise((resolve) => {
    const res = {
      statusCode: 200, headers: {},
      status(c) { this.statusCode = c; return this; },
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; return this; },
      end(text) { resolve({ status: this.statusCode, body: text ? JSON.parse(text) : null }); },
    };
    route({ method, url, headers: { cookie, host: 'localhost' }, body }, res);
  });
}
const cookieOf = async (u) => {
  const res = { headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; } };
  await createSession(res, u);
  return String(res.headers['set-cookie']).split(';')[0];
};

async function clean(db) {
  const ids = "(SELECT id FROM tenants WHERE slug LIKE 'zz-prices-%')";
  await db.query(`DELETE FROM staff_sessions WHERE user_id IN (SELECT id FROM staff_users WHERE tenant_id IN ${ids})`);
  await db.query(`DELETE FROM stylist_services WHERE stylist_id IN (SELECT id FROM stylists WHERE tenant_id IN ${ids})`);
  for (const t of ['stylists', 'staff_users', 'services']) await db.query(`DELETE FROM ${t} WHERE tenant_id IN ${ids}`);
  await db.query("DELETE FROM tenants WHERE slug LIKE 'zz-prices-%'");
}

test('starting prices: off, then the lowest online price, per hour where set, one salon at a time', { skip }, async () => {
  await ensureSchema();
  const db = pool();
  await clean(db);
  try {
    const salon = async (slug) => (await db.query(
      "INSERT INTO tenants (slug, name, timezone) VALUES ($1, $2, 'America/New_York') RETURNING id", [slug, `ZZ ${slug}`])).rows[0].id;
    const a = await salon('zz-prices-a');
    const b = await salon('zz-prices-b');
    const service = async (t, slug, name, category, sort) => (await db.query(
      `INSERT INTO services (tenant_id, slug, name, category, blurb, duration_min, sort_order)
       VALUES ($1, $2, $3, $4, '', 60, $5) RETURNING id`, [t, slug, name, category, sort])).rows[0].id;
    const cut = await service(a, 'womens-cut', "Women's Cut", 'cuts', 1);
    const fix = await service(a, 'corrective-color', 'Corrective Color', 'color', 2);
    const gloss = await service(a, 'gloss-or-toner', 'Gloss or Toner', 'color', 3);
    const cutB = await service(b, 'womens-cut', "Women's Cut", 'cuts', 1);
    const person = async (t, email, role, svc, ics) => (await db.query(
      `INSERT INTO staff_users (tenant_id, email, password_hash, name, role, onboarded_at, services, google_ics)
       VALUES ($1, $2, 'x', 'ZZ Price', $3, now(), $4::jsonb, $5) RETURNING *`,
      [t, email, role, JSON.stringify(svc || {}), ics])).rows[0];
    const chair = async (t, slug, user, list) => {
      const { rows: [s] } = await db.query(
        'INSERT INTO stylists (tenant_id, slug, name, active, staff_user_id) VALUES ($1, $2, $2, true, $3) RETURNING id', [t, slug, user.id]);
      for (const id of list) await db.query('INSERT INTO stylist_services (stylist_id, service_id) VALUES ($1, $2)', [s.id, id]);
    };
    const on = 'https://calendar.google.com/zz';
    const p1 = await person(a, 'zz-prices-1@example.com', 'stylist', { cuts: { on: true }, items: { 'womens-cut': { on: true, price: 65 }, 'corrective-color': { price: 95 } } }, on);
    const p2 = await person(a, 'zz-prices-2@example.com', 'stylist', { items: { 'womens-cut': { on: true, price: 52.5 } } }, on);
    // Nobody can book this one online: no calendar connected.
    const p3 = await person(a, 'zz-prices-3@example.com', 'stylist', { items: { 'womens-cut': { on: true, price: 10 } } }, null);
    const q1 = await person(b, 'zz-prices-4@example.com', 'stylist', { items: { 'womens-cut': { on: true, price: 5 } } }, on);
    await chair(a, 'zz-one', p1, [cut, fix, gloss]);
    await chair(a, 'zz-two', p2, [cut]);
    await chair(a, 'zz-three', p3, [cut]);
    await chair(b, 'zz-four', q1, [cutB]);
    // The lowest price of all, on a chair whose login is switched off: no
    // prices for a stylist without a working login (Luis via Chief, 2026-12-02).
    const gone = await person(a, 'zz-prices-5@example.com', 'stylist', { items: { 'womens-cut': { on: true, price: 20 } } }, on);
    await db.query("UPDATE staff_users SET status = 'disabled' WHERE id = $1", [gone.id]);
    await chair(a, 'zz-gone', gone, [cut]);
    const feed = async (slug) => {
      const r = await call(services, 'GET', { url: `/api/services?salon=${slug}` });
      assert.equal(r.status, 200);
      return { salon: r.body.salon, of: Object.fromEntries(r.body.services.map((s) => [s.slug, s])) };
    };

    // A new salon shows no prices, and the feed does not carry them.
    let f = await feed('zz-prices-a');
    assert.equal(f.salon.showPrices, false);
    assert.equal(f.of['womens-cut'].startingAt, null);
    assert.ok(!JSON.stringify(f).includes('52.5'), 'a hidden price is not in the answer at all');

    // Only the owner or an admin switches them on or changes a unit.
    const owner = await cookieOf(await person(a, 'zz-prices-own@example.com', 'owner', {}, null));
    for (const who of [p1, await person(a, 'zz-prices-mgr@example.com', 'manager', {}, null)]) {
      const cookie = await cookieOf(who);
      for (const body of [{ showPrices: true }, { priceUnit: { slug: 'corrective-color', unit: 'hour' } }]) {
        assert.equal((await call(business, 'PATCH', { cookie, body })).status, 403);
      }
    }
    assert.equal((await call(business, 'PATCH', { cookie: owner, body: { showPrices: true } })).status, 200);
    let r = await call(business, 'PATCH', { cookie: owner, body: { priceUnit: { slug: 'corrective-color', unit: 'hour' } } });
    assert.equal(r.status, 200);
    assert.equal((await call(business, 'PATCH', { cookie: owner, body: { priceUnit: { slug: 'corrective-color', unit: 'day' } } })).status, 400);
    assert.equal((await call(business, 'PATCH', { cookie: owner, body: { priceUnit: { slug: 'zz-nothing', unit: 'hour' } } })).status, 404);

    f = await feed('zz-prices-a');
    assert.equal(f.salon.showPrices, true);
    assert.equal(f.of['womens-cut'].startingAt, 52.5, 'the lowest of those with a login who can be booked');
    assert.equal(f.of['womens-cut'].priceUnit, 'visit');
    assert.equal(f.of['corrective-color'].startingAt, 95);
    assert.equal(f.of['corrective-color'].priceUnit, 'hour');
    assert.equal(f.of['gloss-or-toner'].startingAt, null, 'nobody priced it, so it shows none');

    // What the owner sees in Settings, Salon is what clients see.
    r = await call(business, 'GET', { cookie: owner, url: '/api/staff/business?prices=1' });
    assert.equal(r.status, 200);
    assert.equal(r.body.showPrices, true);
    const mine = Object.fromEntries(r.body.services.map((s) => [s.slug, s]));
    assert.equal(mine['womens-cut'].startingAt, 52.5);
    assert.equal(mine['corrective-color'].priceUnit, 'hour');
    assert.equal(mine['gloss-or-toner'].startingAt, null);
    assert.equal((await call(business, 'GET', { cookie: await cookieOf(p1), url: '/api/staff/business?prices=1' })).status, 403);

    // The other salon is untouched: still off, its own price, its own unit.
    f = await feed('zz-prices-b');
    assert.equal(f.salon.showPrices, false);
    await db.query('UPDATE tenants SET show_prices = true WHERE id = $1', [b]);
    f = await feed('zz-prices-b');
    assert.deepEqual(Object.keys(f.of), ['womens-cut']);
    assert.equal(f.of['womens-cut'].startingAt, 5);

    // And off again hides them.
    assert.equal((await call(business, 'PATCH', { cookie: owner, body: { showPrices: false } })).status, 200);
    assert.equal((await feed('zz-prices-a')).of['womens-cut'].startingAt, null);
  } finally {
    await clean(db);
  }
});

test('the migration: Synergy\'s Corrective Color per hour once, the owner\'s later choice kept', { skip }, async () => {
  await ensureSchema();
  const db = pool();
  const { rows: [c] } = await db.query(
    "SELECT v.id, v.price_unit FROM services v JOIN tenants t ON t.id = v.tenant_id WHERE t.slug = 'synergy' AND v.slug = 'corrective-color'");
  const { rows: [other] } = await db.query(
    "SELECT count(*)::int AS n FROM services v JOIN tenants t ON t.id = v.tenant_id WHERE t.slug = 'synergy' AND v.slug <> 'corrective-color' AND v.price_unit <> 'visit'");
  assert.equal(c.price_unit, 'hour');
  assert.equal(other.n, 0);
  const { readFile } = await import('node:fs/promises');
  const sql = await readFile(new URL('../db/migrations/070-starting-prices.sql', import.meta.url), 'utf8');
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query("UPDATE services SET price_unit = 'visit' WHERE id = $1", [c.id]);
    await client.query(sql);
    const { rows: [after] } = await client.query('SELECT price_unit FROM services WHERE id = $1', [c.id]);
    assert.equal(after.price_unit, 'visit', 'running it again does not undo the owner');
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
});
