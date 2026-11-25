/**
 * The no-show policy and stylist pay settings, through the real handler:
 * only the owner saves; a partial save keeps what it leaves out; the version
 * moves only when what a guest agrees to changes; a stylist reads only their
 * own chair; rent never reaches back before the day it was set up.
 *
 * Runs on a tenant of its own (ZZ), created and removed here, so the real
 * salon's settings are never touched.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { takeTurnsWithCardFixtures } from './card-fixtures-lock.js';

import { createSession } from '../api/_lib/auth.js';
import { pool } from '../api/_lib/db.js';
import { ensureSchema } from '../api/_lib/ensure-schema.js';
import { setStripeTransport } from '../api/_lib/stripe.js';
import money from '../api/staff/_routes/money.js';

const skip = process.env.DATABASE_URL ? false : 'DATABASE_URL is not set';
takeTurnsWithCardFixtures();
const TENANT = 'zz-cof-money';
const ZONE = 'America/New_York';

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
  const t = "(SELECT id FROM tenants WHERE slug = 'zz-cof-money')";
  await db.query(`DELETE FROM holdback_ledger WHERE tenant_id IN ${t}`);
  await db.query(`DELETE FROM stylists WHERE tenant_id IN ${t}`);
  await db.query(`DELETE FROM staff_sessions WHERE user_id IN (SELECT id FROM staff_users WHERE tenant_id IN ${t})`);
  await db.query(`DELETE FROM staff_users WHERE tenant_id IN ${t}`);
  await db.query("DELETE FROM tenants WHERE slug = 'zz-cof-money'");
}

const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const daysBefore = (iso, n) => {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d) - n * 86400000).toISOString().slice(0, 10);
};

test('money settings: policy, pay settings and arrangements', { skip }, async () => {
  await ensureSchema();
  const db = pool();
  await cleanup(db);
  try {
    const { rows: [t] } = await db.query(
      'INSERT INTO tenants (slug, name, timezone) VALUES ($1::text, $2::text, $3::text) RETURNING *', [TENANT, 'ZZ COF Money', ZONE],
    );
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
    const policy = async () => (await call(o, 'GET')).body.policy;

    // Never set: off, no fee, defaults for the rest.
    let r = await call(o, 'GET');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.policy, { on: false, feeCents: null, windowHours: 24, graceMin: 20, stylists: null, version: 0 });
    assert.equal(r.body.policyActive, false);
    assert.deepEqual(r.body.paySettings, { disputeFeePayer: 'salon', rentCarryForward: true });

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
    // With card charges off, switching on would stop every covered
    // stylist's bookings (createBooking skips them): refused, nothing saved.
    const savedKey = process.env.STRIPE_SECRET_KEY;
    delete process.env.STRIPE_SECRET_KEY;
    setStripeTransport(null);
    r = await call(o, 'PATCH', { policy: p });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'CHARGES_OFF');
    assert.equal(r.body.error, "Card charges aren't switched on yet. Turning the policy on now would stop bookings with the covered stylists.");
    assert.deepEqual(await policy(), { on: false, feeCents: null, windowHours: 24, graceMin: 20, stylists: null, version: 0 });
    if (savedKey !== undefined) process.env.STRIPE_SECRET_KEY = savedKey;
    // With charges ready (a stand-in that fails if called: saving never calls Stripe), it saves.
    setStripeTransport(async (method, path) => { throw new Error(`unexpected Stripe call ${method} ${path}`); });
    r = await call(o, 'PATCH', { policy: p });
    assert.equal(r.status, 200);
    r = await call(o, 'GET');
    assert.deepEqual(r.body.policy, { ...p, stylists: null, version: 1 });
    assert.equal(r.body.policyActive, true);

    // Same values keep the version.
    await call(o, 'PATCH', { policy: p });
    assert.equal((await policy()).version, 1);

    // Switching off is only that: the fee, the rest and the version stay.
    r = await call(o, 'PATCH', { policy: { on: false } });
    assert.equal(r.status, 200);
    assert.deepEqual(await policy(), { ...p, on: false, stylists: null, version: 1 });
    r = await call(o, 'PATCH', { policy: { on: true } });
    assert.equal(r.status, 200);
    assert.equal(r.body.policyActive, true);

    // Narrowing the stylists keeps the version; a fee-only edit keeps the
    // stylists, window and grace, and moves it.
    await call(o, 'PATCH', { policy: { stylists: ['zz-cof-nina'] } });
    assert.deepEqual(await policy(), { ...p, stylists: ['zz-cof-nina'], version: 1 });
    await call(o, 'PATCH', { policy: { windowHours: 48, graceMin: 30 } });
    r = await call(o, 'PATCH', { policy: { feeCents: 3000 } });
    assert.equal(r.status, 200);
    const saved = { on: true, feeCents: 3000, windowHours: 48, graceMin: 30, stylists: ['zz-cof-nina'], version: 3 };
    assert.deepEqual(await policy(), saved);

    // Stylists must be this salon's: anything else is refused, never read as "everyone".
    for (const stylists of ['zz-cof-nina', { a: 1 }, [5], ['zz-cof-ghost'], ['tami']]) {
      r = await call(o, 'PATCH', { policy: { stylists } });
      assert.equal(r.status, 400, JSON.stringify(stylists));
    }
    for (const bad of [null, 'off', { fee: 1 }]) {
      r = await call(o, 'PATCH', { policy: bad });
      assert.equal(r.status, 400, JSON.stringify(bad));
    }
    assert.deepEqual(await policy(), saved);
    r = await call(o, 'PATCH', { policy: { stylists: null } });
    assert.equal((await policy()).stylists, null);

    // One thing per save, so a mistake in one part cannot half-save another.
    r = await call(o, 'PATCH', { policy: { feeCents: 4000 }, paySettings: { disputeFeePayer: 'platform' } });
    assert.equal(r.status, 400);
    r = await call(o, 'PATCH', { paySettings: { disputeFeePayer: 'platform' }, stylist: 'zz-cof-nina', arrangement: null });
    assert.equal(r.status, 400);
    assert.equal((await policy()).feeCents, 3000);
    r = await call(o, 'PATCH', {});
    assert.equal(r.status, 400);

    // Pay settings merge; an unknown value is refused, not reset to the default.
    r = await call(o, 'PATCH', { paySettings: { disputeFeePayer: 'platform' } });
    assert.equal(r.body.paySettings.disputeFeePayer, 'platform');
    for (const bad of [{ refundFeePayer: 'platform' }, { serviceFeePayer: 'salon' }, { refundFeePayer: 'nobody' }, { disputeFeePayer: 'everyone' }, { rentCarryForward: 'no' }, { carry: true }, null]) {
      r = await call(o, 'PATCH', { paySettings: bad });
      assert.equal(r.status, 400, JSON.stringify(bad));
    }
    r = await call(o, 'PATCH', { paySettings: { rentCarryForward: false } });
    assert.deepEqual(r.body.paySettings, { disputeFeePayer: 'platform', rentCarryForward: false });

    // Arrangements. A start typed far in the past only fixes the weekday:
    // rent is owed from the week holding today, not from 2024.
    r = await call(o, 'PATCH', { stylist: 'zz-cof-nina', arrangement: { payType: 'commission', stylistPct: 60 } });
    assert.equal(r.status, 200);
    const renter = { payType: 'booth_renter', rentCents: 20000, rentPeriod: 'week', rentStartsOn: '2024-03-01' };
    r = await call(o, 'PATCH', { stylist: 'zz-cof-other', arrangement: renter });
    assert.equal(r.status, 200);
    const from = async (slug) => (await db.query(
      "SELECT to_char(rent_accrues_from, 'YYYY-MM-DD') AS d FROM stylists WHERE tenant_id = $1 AND slug = $2", [t.id, slug],
    )).rows[0].d;
    assert.equal(await from('zz-cof-other'), today());
    assert.equal(await from('zz-cof-nina'), null);
    r = await call(o, 'PATCH', { stylist: 'zz-cof-nina', arrangement: { payType: 'commission', stylistPct: 160 } });
    assert.equal(r.status, 400);
    r = await call(o, 'PATCH', { stylist: 'zz-cof-nobody', arrangement: { payType: 'commission', stylistPct: 60 } });
    assert.equal(r.status, 404);

    r = await call(o, 'GET');
    const byslug = Object.fromEntries(r.body.stylists.map((s) => [s.slug, s]));
    assert.deepEqual(byslug['zz-cof-nina'].arrangement, { payType: 'commission', stylistPct: 60 });
    assert.deepEqual(byslug['zz-cof-other'].arrangement, renter);
    assert.equal(byslug['zz-cof-other'].rentDueCents, 20000);
    assert.equal(byslug['zz-cof-other'].platformDueCents, 0);
    assert.equal(byslug['zz-cof-nina'].rentDueCents, 0);
    assert.equal(byslug['zz-cof-nina'].hasStripeAccount, true);
    assert.equal(byslug['zz-cof-other'].hasStripeAccount, false);
    const { rows: [oth] } = await db.query("SELECT id FROM stylists WHERE tenant_id = $1 AND slug = 'zz-cof-other'", [t.id]);
    const accrued = async (id) => (await db.query(
      "SELECT amount_cents AS a FROM holdback_ledger WHERE stylist_id = $1 AND kind = 'accrual' ORDER BY period_start", [id],
    )).rows.map((x) => x.a);
    assert.deepEqual(await accrued(oth.id), [20000]);

    // Carry-forward on: still only that one week, plus the platform debit.
    await db.query(
      "INSERT INTO holdback_ledger (tenant_id, stylist_id, owed_to, kind, period_start, amount_cents) VALUES ($1, $2, 'platform', 'refund_fee', $3::date, 160)", [t.id, oth.id, today()],
    );
    await call(o, 'PATCH', { paySettings: { rentCarryForward: true } });
    const wk = (await call(o, 'GET')).body.stylists.find((s) => s.slug === 'zz-cof-other');
    assert.equal(wk.platformDueCents, 160);
    assert.equal(wk.rentDueCents, 20000);

    // Renter, commission, then renter again with the original start: the
    // save stamps a new day, so the months on commission are never rent.
    await db.query("UPDATE stylists SET rent_accrues_from = '2024-03-01' WHERE id = $1", [oth.id]);
    await call(o, 'PATCH', { stylist: 'zz-cof-other', arrangement: { payType: 'commission', stylistPct: 50 } });
    assert.equal(await from('zz-cof-other'), null);
    await call(o, 'PATCH', { stylist: 'zz-cof-other', arrangement: renter });
    assert.equal(await from('zz-cof-other'), today());
    await call(o, 'GET');
    assert.deepEqual(await accrued(oth.id), [20000]);

    // A rent change prices the periods already begun at the rent in force:
    // the save accrues them at the stored row first, then changes it.
    const start = daysBefore(today(), 21);
    const { rows: [third] } = await db.query(
      `INSERT INTO stylists (tenant_id, slug, name, active, pay_type, rent_cents, rent_period, rent_starts_on, rent_accrues_from)
       VALUES ($1, 'zz-cof-third', 'ZZ COF Third', true, 'booth_renter', 20000, 'week', $2::date, $2::date) RETURNING id`, [t.id, start],
    );
    const raised = { payType: 'booth_renter', rentCents: 30000, rentPeriod: 'week', rentStartsOn: start };
    r = await call(o, 'PATCH', { stylist: 'zz-cof-third', arrangement: raised });
    assert.equal(r.status, 200);
    assert.deepEqual(await accrued(third.id), [20000, 20000, 20000, 20000]);
    assert.equal(await from('zz-cof-third'), today());
    // Saving the same arrangement again changes nothing, the day included.
    await db.query('UPDATE stylists SET rent_accrues_from = $2::date WHERE id = $1', [third.id, daysBefore(today(), 3)]);
    await call(o, 'PATCH', { stylist: 'zz-cof-third', arrangement: raised });
    assert.equal(await from('zz-cof-third'), daysBefore(today(), 3));
    assert.deepEqual(await accrued(third.id), [20000, 20000, 20000, 20000]);

    // A stylist sees only their own chair.
    r = await call(n, 'GET');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.stylists.map((s) => s.slug), ['zz-cof-nina']);

    // Clearing.
    r = await call(o, 'PATCH', { stylist: 'zz-cof-third', arrangement: null });
    assert.equal(r.status, 200);
    const { rows: [cleared] } = await db.query(
      'SELECT pay_type, stylist_pct, rent_cents, rent_accrues_from FROM stylists WHERE id = $1', [third.id],
    );
    assert.deepEqual({ ...cleared }, { pay_type: null, stylist_pct: null, rent_cents: null, rent_accrues_from: null });
  } finally {
    setStripeTransport(null);
    await cleanup(db);
  }
});
