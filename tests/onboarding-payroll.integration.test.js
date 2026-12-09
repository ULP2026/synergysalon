/**
 * "How you get paid" in onboarding (asked for 2026-12-09, RJ with Luis and
 * Sydaria on a call): somebody still setting up can connect their own Stripe
 * account for Payroll, optionally, through the real endpoints:
 *
 * - Payroll answers them with their Stripe state only: no balance, no
 *   earnings, no history (they have none, and the app is not theirs yet);
 * - Connect works for them (it makes their Express account and returns
 *   Stripe's setup link), and nothing else in Payroll does: a cash out is
 *   refused with ONBOARDING, as every other endpoint refuses them;
 * - the step is saved like the others, so coming back from Stripe resumes
 *   setup on it.
 *
 * Stripe is a stand-in. Commits ZZ rows (sessions need a real user), and
 * removes them after.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { createSession } from '../api/_lib/auth.js';
import { pool } from '../api/_lib/db.js';
import { ensureSchema } from '../api/_lib/ensure-schema.js';
import { setStripeTransport } from '../api/_lib/stripe.js';
import payroll from '../api/staff/_routes/payroll.js';
import profile from '../api/staff/_routes/profile.js';

const skip = process.env.DATABASE_URL ? false : 'DATABASE_URL is not set';

function call(route, cookie, method, path, body) {
  return new Promise((resolve) => {
    const out = {
      statusCode: 200, headers: {},
      status(c) { this.statusCode = c; return this; },
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; return this; },
      end(text) { resolve({ status: this.statusCode, body: text ? JSON.parse(text) : null }); },
    };
    route({ method, url: path, headers: { cookie, host: 'localhost' }, body }, out);
  });
}
async function sessionFor(user) {
  const res = { headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; } };
  await createSession(res, user);
  return String(res.headers['set-cookie']).split(';')[0];
}
async function cleanup(db) {
  await db.query("DELETE FROM staff_sessions WHERE user_id IN (SELECT id FROM staff_users WHERE email LIKE 'zz-obp-%')");
  await db.query("DELETE FROM staff_users WHERE email LIKE 'zz-obp-%'");
}

test('onboarding: connect Stripe for Payroll, optional, and nothing else in Payroll', { skip }, async () => {
  await ensureSchema();
  const db = pool();
  await cleanup(db);
  const calls = [];
  setStripeTransport(async (method, path, params) => {
    calls.push({ method, path, params });
    if (method === 'POST' && path === '/accounts') return { id: 'acct_zzobp1', details_submitted: false, payouts_enabled: false, capabilities: { transfers: 'inactive' } };
    if (method === 'POST' && path === '/account_links') return { url: `https://connect.stripe.test/setup/${params.account}` };
    if (method === 'GET' && path.startsWith('/accounts/')) return { id: 'acct_zzobp1', details_submitted: false, payouts_enabled: false, capabilities: { transfers: 'inactive' } };
    throw new Error(`unexpected Stripe call ${method} ${path}`);
  });
  try {
    const { rows: [t] } = await db.query("SELECT id FROM tenants WHERE slug = 'synergy'");
    // Still setting up: onboarded_at is NULL.
    const { rows: [u] } = await db.query(
      `INSERT INTO staff_users (tenant_id, email, password_hash, name, role, onboarded_at)
       VALUES ($1, 'zz-obp-new@example.com', 'x', 'ZZ OBP New', 'stylist', NULL) RETURNING *`, [t.id]);
    const c = await sessionFor(u);

    let r = await call(payroll, c, 'GET', '/api/staff/payroll');
    assert.equal(r.status, 200, 'Payroll answers somebody still setting up');
    assert.equal(r.body.stripe.configured, true);
    assert.equal(r.body.stripe.connected, false);
    assert.equal(r.body.balance, undefined, 'no balance while setting up');
    assert.equal(r.body.earnings, undefined);
    assert.equal(r.body.history, undefined);

    r = await call(payroll, c, 'POST', '/api/staff/payroll', { action: 'cashout' });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'ONBOARDING', 'a cash out waits until setup is finished');

    r = await call(payroll, c, 'POST', '/api/staff/payroll', { action: 'connect' });
    assert.equal(r.status, 200);
    assert.equal(r.body.url, 'https://connect.stripe.test/setup/acct_zzobp1');
    const link = calls.find((x) => x.path === '/account_links');
    assert.match(link.params.return_url, /stripe=return/);
    const { rows: [stored] } = await db.query('SELECT stripe_account_id FROM staff_users WHERE id = $1', [u.id]);
    assert.equal(stored.stripe_account_id, 'acct_zzobp1');

    // The step is kept, so back from Stripe they land on it again.
    r = await call(profile, c, 'PATCH', '/api/staff/profile', { onboardingStep: 'payout' });
    assert.equal(r.status, 200);
    r = await call(profile, c, 'GET', '/api/staff/profile');
    assert.equal(r.body.onboardingStep, 'payout');

    // Once set up, Payroll is the whole thing again.
    await db.query('UPDATE staff_users SET onboarded_at = now() WHERE id = $1', [u.id]);
    r = await call(payroll, c, 'GET', '/api/staff/payroll');
    assert.equal(r.status, 200);
    assert.ok(r.body.balance, 'the balance is back once set up');
  } finally {
    setStripeTransport(null);
    await cleanup(db);
  }
});
