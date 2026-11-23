/**
 * The no-show policy and stylist pay settings, through the real handler:
 * only the owner saves; the version moves only when what a guest agrees to
 * changes; a stylist reads only their own chair. ZZ rows, removed after.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { createSession } from '../api/_lib/auth.js';
import { pool } from '../api/_lib/db.js';
import { ensureSchema } from '../api/_lib/ensure-schema.js';
import money from '../api/staff/_routes/money.js';

const skip = process.env.DATABASE_URL ? false : 'DATABASE_URL is not set';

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
  await db.query("UPDATE stylists SET staff_user_id = NULL WHERE staff_user_id IN (SELECT id FROM staff_users WHERE email LIKE 'zz-cof-%')");
  await db.query("DELETE FROM holdback_ledger WHERE stylist_id IN (SELECT id FROM stylists WHERE slug LIKE 'zz-cof-%')");
  await db.query("DELETE FROM stylists WHERE slug LIKE 'zz-cof-%'");
  await db.query("DELETE FROM staff_sessions WHERE user_id IN (SELECT id FROM staff_users WHERE email LIKE 'zz-cof-%')");
  await db.query("DELETE FROM staff_users WHERE email LIKE 'zz-cof-%'");
}

test('money settings: policy, version, pay settings and arrangements', { skip }, async () => {
  await ensureSchema();
  const db = pool();
  await cleanup(db);
  const { rows: [t] } = await db.query("SELECT * FROM tenants WHERE slug = 'synergy'");
  const before = await db.query('SELECT noshow_policy, pay_settings FROM tenants WHERE id = $1', [t.id]);
  try {
    await db.query('UPDATE tenants SET noshow_policy = NULL, pay_settings = $2::jsonb WHERE id = $1', [t.id, '{}']);
    const add = async (email, name, role) => (await db.query(
      `INSERT INTO staff_users (tenant_id, email, password_hash, name, role, onboarded_at)
       VALUES ($1, $2, 'x', $3, $4, now()) RETURNING *`, [t.id, email, name, role],
    )).rows[0];
    const owner = await add('zz-cof-owner@example.com', 'ZZ COF Owner', 'owner');
    const nina = await add('zz-cof-nina@example.com', 'ZZ COF Nina', 'stylist');
    const other = await add('zz-cof-other@example.com', 'ZZ COF Other', 'stylist');
    await db.query("UPDATE staff_users SET stripe_account_id = 'acct_zzcof' WHERE id = $1", [nina.id]);
    for (const [slug, u] of [['zz-cof-nina', nina], ['zz-cof-other', other]]) {
      await db.query('INSERT INTO stylists (tenant_id, slug, name, active, staff_user_id) VALUES ($1, $2, $2, true, $3)', [t.id, slug, u.id]);
    }
    const n = await sessionFor(nina);
    const o = await sessionFor(owner);

    // Never set: off, no fee, defaults for the rest.
    let r = await call(o, 'GET');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.policy, { on: false, feeCents: null, windowHours: 24, graceMin: 20, stylists: null, version: 0 });
    assert.equal(r.body.policyActive, false);
    assert.deepEqual(r.body.paySettings, { disputeFeePayer: 'salon', serviceFeePayer: 'stylist', refundFeePayer: 'stylist', rentCarryForward: true });

    // A stylist cannot change anything.
    r = await call(n, 'PATCH', { policy: { on: true, feeCents: 2500, windowHours: 24, graceMin: 20 } });
    assert.equal(r.status, 403);
    r = await call(n, 'PATCH', { stylist: 'zz-cof-nina', arrangement: { payType: 'commission', stylistPct: 99 } });
    assert.equal(r.status, 403);

    // On with no fee is refused, out of range is refused.
    r = await call(o, 'PATCH', { policy: { on: true } });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /fee/i);
    r = await call(o, 'PATCH', { policy: { on: true, feeCents: 2500, windowHours: 500 } });
    assert.equal(r.status, 400);

    const p = { on: true, feeCents: 2500, windowHours: 24, graceMin: 20 };
    r = await call(o, 'PATCH', { policy: p });
    assert.equal(r.status, 200);
    r = await call(o, 'GET');
    assert.deepEqual(r.body.policy, { ...p, stylists: null, version: 1 });
    assert.equal(r.body.policyActive, true);

    // Same values, or switching off and on, keep the version; a changed fee moves it.
    await call(o, 'PATCH', { policy: p });
    assert.equal((await call(o, 'GET')).body.policy.version, 1);
    await call(o, 'PATCH', { policy: { ...p, on: false } });
    await call(o, 'PATCH', { policy: { ...p, stylists: ['zz-cof-nina'] } });
    assert.equal((await call(o, 'GET')).body.policy.version, 1);
    await call(o, 'PATCH', { policy: { ...p, feeCents: 3000 } });
    assert.equal((await call(o, 'GET')).body.policy.version, 2);

    // Pay settings merge; a bad value falls back to its default.
    r = await call(o, 'PATCH', { paySettings: { disputeFeePayer: 'platform' } });
    assert.equal(r.body.paySettings.disputeFeePayer, 'platform');
    r = await call(o, 'PATCH', { paySettings: { rentCarryForward: false, refundFeePayer: 'nobody' } });
    assert.deepEqual(r.body.paySettings, { disputeFeePayer: 'platform', serviceFeePayer: 'stylist', refundFeePayer: 'stylist', rentCarryForward: false });

    // Arrangements.
    r = await call(o, 'PATCH', { stylist: 'zz-cof-nina', arrangement: { payType: 'commission', stylistPct: 60 } });
    assert.equal(r.status, 200);
    r = await call(o, 'PATCH', { stylist: 'zz-cof-other', arrangement: { payType: 'booth_renter', rentCents: 20000, rentPeriod: 'week', rentStartsOn: '2026-11-02' } });
    assert.equal(r.status, 200);
    r = await call(o, 'PATCH', { stylist: 'zz-cof-nina', arrangement: { payType: 'commission', stylistPct: 160 } });
    assert.equal(r.status, 400);
    r = await call(o, 'PATCH', { stylist: 'zz-cof-nobody', arrangement: { payType: 'commission', stylistPct: 60 } });
    assert.equal(r.status, 404);

    r = await call(o, 'GET');
    const byslug = Object.fromEntries(r.body.stylists.map((s) => [s.slug, s]));
    assert.deepEqual(byslug['zz-cof-nina'].arrangement, { payType: 'commission', stylistPct: 60 });
    assert.deepEqual(byslug['zz-cof-other'].arrangement, { payType: 'booth_renter', rentCents: 20000, rentPeriod: 'week', rentStartsOn: '2026-11-02' });
    // Dues: carry-forward is off by now, so a renter owes the current period only.
    assert.equal(byslug['zz-cof-other'].rentDueCents, 20000);
    assert.equal(byslug['zz-cof-other'].platformDueCents, 0);
    assert.equal(byslug['zz-cof-nina'].rentDueCents, 0);
    const { rows: [oth] } = await db.query("SELECT id FROM stylists WHERE slug = 'zz-cof-other'");
    await db.query(
      "INSERT INTO holdback_ledger (tenant_id, stylist_id, owed_to, kind, period_start, amount_cents) VALUES ($1, $2, 'platform', 'refund_fee', '2026-11-02', 160)", [t.id, oth.id],
    );
    await call(o, 'PATCH', { paySettings: { rentCarryForward: true } });
    const wk = (await call(o, 'GET')).body.stylists.find((s) => s.slug === 'zz-cof-other');
    assert.equal(wk.platformDueCents, 160);
    assert.ok(wk.rentDueCents >= 40000 && wk.rentDueCents % 20000 === 0, `carried rent ${wk.rentDueCents}`);
    assert.equal(byslug['zz-cof-nina'].hasStripeAccount, true);
    assert.equal(byslug['zz-cof-other'].hasStripeAccount, false);

    // A stylist sees only their own chair.
    r = await call(n, 'GET');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.stylists.map((s) => s.slug), ['zz-cof-nina']);

    // Clearing.
    r = await call(o, 'PATCH', { stylist: 'zz-cof-nina', arrangement: null });
    assert.equal(r.status, 200);
    const { rows: [cleared] } = await db.query("SELECT pay_type, stylist_pct FROM stylists WHERE slug = 'zz-cof-nina'");
    assert.equal(cleared.pay_type, null);
    assert.equal(cleared.stylist_pct, null);
  } finally {
    await cleanup(db);
    await db.query('UPDATE tenants SET noshow_policy = $2::jsonb, pay_settings = $3::jsonb WHERE id = $1', [
      t.id, before.rows[0].noshow_policy == null ? null : JSON.stringify(before.rows[0].noshow_policy), JSON.stringify(before.rows[0].pay_settings ?? {}),
    ]);
  }
});
