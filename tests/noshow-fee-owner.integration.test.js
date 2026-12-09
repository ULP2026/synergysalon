/**
 * The owner sets a stylist's no-show fee from the No-show policy card
 * (RJ, 2026-12-09: "move that under No show policy", kept beside the
 * stylist's prices as well). It is the same fee the stylist types in their
 * own settings: written into their login's `services.noShowFee` and copied
 * onto their chair, so both places always show one figure.
 *
 * Runs on a tenant of its own (ZZ), created and removed here.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { takeTurnsWithCardFixtures } from './card-fixtures-lock.js';

import { createSession } from '../api/_lib/auth.js';
import { pool } from '../api/_lib/db.js';
import { ensureSchema } from '../api/_lib/ensure-schema.js';
import money from '../api/staff/_routes/money.js';

const skip = process.env.DATABASE_URL ? false : 'DATABASE_URL is not set';
takeTurnsWithCardFixtures();
const TENANT = 'zz-nsfee';

function call(cookie, method, body) {
  return new Promise((resolve) => {
    const out = {
      statusCode: 200, headers: {},
      status(c) { this.statusCode = c; return this; },
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; return this; },
      end(text) { resolve({ status: this.statusCode, body: text ? JSON.parse(text) : null }); },
    };
    money({ method, url: '/api/staff/money', headers: { cookie, host: 'localhost' }, body }, out);
  });
}
async function sessionFor(user) {
  const res = { headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; } };
  await createSession(res, user);
  return String(res.headers['set-cookie']).split(';')[0];
}
async function cleanup(db) {
  const t = `(SELECT id FROM tenants WHERE slug = '${TENANT}')`;
  await db.query(`DELETE FROM stylists WHERE tenant_id IN ${t}`);
  await db.query(`DELETE FROM staff_sessions WHERE user_id IN (SELECT id FROM staff_users WHERE tenant_id IN ${t})`);
  await db.query(`DELETE FROM staff_users WHERE tenant_id IN ${t}`);
  await db.query(`DELETE FROM tenants WHERE slug = '${TENANT}'`);
}

test('the owner sets a stylist no-show fee from the policy card', { skip }, async () => {
  await ensureSchema();
  const db = pool();
  await cleanup(db);
  try {
    const { rows: [t] } = await db.query(
      "INSERT INTO tenants (slug, name, timezone) VALUES ($1::text, 'ZZ NS Fee', 'America/New_York') RETURNING *", [TENANT],
    );
    const add = async (email, name, role) => (await db.query(
      `INSERT INTO staff_users (tenant_id, email, password_hash, name, role, onboarded_at, services)
       VALUES ($1, $2, 'x', $3, $4, now(), '{"cuts":{"on":true,"price":40}}'::jsonb) RETURNING *`, [t.id, email, name, role],
    )).rows[0];
    const owner = await add('zz-nsfee-owner@example.com', 'Owna ZZ', 'owner');
    const nina = await add('zz-nsfee-nina@example.com', 'Nina ZZ', 'stylist');
    await db.query("INSERT INTO stylists (tenant_id, slug, name, active, staff_user_id) VALUES ($1, 'zz-nsfee-nina', 'Nina ZZ', true, $2)", [t.id, nina.id]);
    await db.query("INSERT INTO stylists (tenant_id, slug, name, active) VALUES ($1, 'zz-nsfee-nologin', 'Nolo ZZ', true)", [t.id]);
    const o = await sessionFor(owner);
    const n = await sessionFor(nina);
    const fee = async (slug) => (await db.query('SELECT noshow_fee_cents AS c FROM stylists WHERE slug = $1', [slug])).rows[0].c;
    const own = async () => (await db.query('SELECT services FROM staff_users WHERE id = $1', [nina.id])).rows[0].services;

    // A stylist cannot set anyone's fee here (their own is in their settings).
    let r = await call(n, 'PATCH', { noShowFee: { stylist: 'zz-nsfee-nina', fee: '25' } });
    assert.equal(r.status, 403);
    assert.equal(await fee('zz-nsfee-nina'), null);

    // The owner sets it: on the chair and in the stylist's own settings, the rest kept.
    r = await call(o, 'PATCH', { noShowFee: { stylist: 'zz-nsfee-nina', fee: '25' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body, { ok: true, stylist: 'zz-nsfee-nina', feeCents: 2500 });
    assert.equal(await fee('zz-nsfee-nina'), 2500);
    assert.equal((await own()).noShowFee, 25);
    assert.deepEqual((await own()).cuts, { on: true, price: 40 });
    r = await call(o, 'GET');
    assert.equal(r.body.chairs['zz-nsfee-nina'].fee, 2500);

    // The same rule as the stylist's own box: $0 (none) or $0.50 to $1,000.
    for (const bad of ['0.25', '1001', '-5', 'abc']) {
      r = await call(o, 'PATCH', { noShowFee: { stylist: 'zz-nsfee-nina', fee: bad } });
      assert.equal(r.status, 400, bad);
    }
    assert.equal(await fee('zz-nsfee-nina'), 2500);

    // Empty is no fee: nothing on the chair, nothing in their settings.
    r = await call(o, 'PATCH', { noShowFee: { stylist: 'zz-nsfee-nina', fee: '' } });
    assert.equal(r.status, 200);
    assert.equal(r.body.feeCents, null);
    assert.equal(await fee('zz-nsfee-nina'), null);
    assert.equal((await own()).noShowFee, null);

    // No fee until a stylist has a login (Luis via Chief, 2026-12-01).
    r = await call(o, 'PATCH', { noShowFee: { stylist: 'zz-nsfee-nologin', fee: '25' } });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'NO_LOGIN');
    assert.equal(await fee('zz-nsfee-nologin'), null);

    r = await call(o, 'PATCH', { noShowFee: { stylist: 'zz-nobody', fee: '25' } });
    assert.equal(r.status, 404);

    // One thing per save, as before.
    r = await call(o, 'PATCH', { policy: { graceMin: 15 }, noShowFee: { stylist: 'zz-nsfee-nina', fee: '25' } });
    assert.equal(r.status, 400);
  } finally {
    await cleanup(db);
  }
});
