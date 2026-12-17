/**
 * Cash Out from paid visits (TICKET_CHECKOUT=on): the balance starts at $0,
 * is what visit-money.js wrote, and a cash out takes from it once, whoever
 * presses. The first cash out is $1 (payroll-payable has the rule). Off,
 * Payroll reads the same balance: booked visits are never owed (Chief,
 * 2026-12-07; until then it was the value of the visits that happened).
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';

import { call, cleanup, noStripe, quietEnv, setup, signed, stripe, visit } from './ticket-fixtures.js';

const skip = process.env.DATABASE_URL ? false : 'DATABASE_URL is not set';
let restore;
before(() => { restore = quietEnv(); });
after(() => { restore(); noStripe(); });

/** Accounts and transfers on top of the checkout stand-in. */
function bank() {
  const made = new Map();
  return stripe({
    made,
    other({ method, path, params, key }) {
      if (method === 'GET' && path.startsWith('/accounts/')) {
        return { id: path.slice(10), details_submitted: true, payouts_enabled: true, capabilities: { transfers: 'active' }, requirements: { currently_due: [] } };
      }
      if (method === 'POST' && path === '/transfers') {
        if (!made.has(key)) made.set(key, { id: `tr_${made.size + 1}`, amount: params.amount, currency: 'usd', destination: params.destination, reversed: false, transfer_group: params.transfer_group });
        return made.get(key);
      }
      if (method === 'GET' && path.startsWith('/transfers/')) return [...made.values()].find((t) => t.id === path.slice(11));
      if (method === 'GET' && path === '/transfers') return { data: [...made.values()].filter((t) => t.transfer_group === params.transfer_group) };
      throw new Error(`unexpected ${method} ${path}`);
    },
  });
}
const get = async (f, who) => (await call(f.cookie[who], 'GET', 'payroll')).body;
const post = (f, who, body) => call(f.cookie[who], 'POST', 'payroll', body);
const payFor = (f, a, o = {}) => call(f.cookie.owner, 'POST', 'checkout', {
  ref: a.ref, action: 'pay', requestId: randomUUID(), method: 'card', card: 'client', last4: '4242', tipCents: 2000, totalCents: 12000, authorized: true, consent: signed(o.totalCents ?? 12000), ...o,
});

test("opening Payroll asks Stripe for a fee its notice never brought", { skip }, async () => {
  const f = await setup('led0');
  const s = bank();
  try {
    s.feeLate = true;
    await payFor(f, await visit(f));
    let g = await get(f, 'nina');
    assert.deepEqual([g.balance.availableCents, g.balance.settling], [0, 1]);
    s.feeArrives();
    await f.db.query("UPDATE visit_payments SET authorized_at = now() - interval '5 minutes' WHERE tenant_id = $1::uuid", [f.t.id]);
    g = await get(f, 'nina');
    assert.deepEqual([g.balance.availableCents, g.balance.settling, g.earnings.rows.length], [6780, 0, 1]);
  } finally { await cleanup('led0'); }
});

test('only paid visits count, from $0, and a cash out takes from them once', { skip }, async () => {
  const f = await setup('led1');
  const s = bank();
  try {
    // Before go-live: visits that happened, and money already cashed out for them.
    await visit(f);
    await f.db.query(
      `INSERT INTO cashout_requests (tenant_id, staff_user_id, staff_name, amount_cents, status) VALUES ($1::uuid, $2::uuid, 'ZZ', 5000, 'paid')`,
      [f.t.id, f.users.nina.id]);
    let g = await get(f, 'nina');
    assert.deepEqual([g.ledger, g.balance.availableCents, g.earnings.rows], [true, 0, []]);

    const a = await visit(f);
    await payFor(f, a);
    g = await get(f, 'nina');
    assert.deepEqual(g.balance, { hasChair: true, earnedCents: 6780, paidCents: 0, pendingCents: 0, availableCents: 6780, owedCents: 0, settling: 0, aheadCents: 0, capCents: 100 });
    assert.equal(g.earnings.totalCents, 6780);
    assert.deepEqual([g.earnings.rows[0].ref, g.earnings.rows[0].cents, g.earnings.rows[0].salonCents], [a.ref, 6780, 5000]);

    assert.equal((await post(f, 'nina', { action: 'cashout', amount: 67.81 })).body.code, 'OVER_BALANCE');
    assert.equal((await post(f, 'nina', { action: 'cashout' })).body.amountCents, 100, 'the first is $1');
    g = await get(f, 'nina');
    assert.deepEqual([g.balance.availableCents, g.balance.paidCents, g.balance.capCents], [6680, 100, null]);
    const two = await Promise.all([post(f, 'nina', { action: 'cashout' }), post(f, 'nina', { action: 'cashout' })]);
    assert.deepEqual(two.map((r) => r.status).sort(), [200, 400]);
    assert.equal(s.made.size, 2);
    g = await get(f, 'nina');
    assert.deepEqual([g.balance.availableCents, g.balance.paidCents], [0, 6780]);
    const { rows } = await f.db.query("SELECT stylist_id, amount_cents FROM cashout_requests WHERE tenant_id = $1::uuid AND from_ledger ORDER BY created_at", [f.t.id]);
    assert.deepEqual(rows.map((x) => [x.stylist_id, x.amount_cents]), [[f.chairs.nina.id, 100], [f.chairs.nina.id, 6680]]);

    // Refunded after it was paid out: what is owed back waits for the next visit, never below $0.
    const p = (await call(f.cookie.owner, 'GET', `checkout?ref=${a.ref}`)).body.payment;
    await call(f.cookie.owner, 'POST', 'checkout', { ref: a.ref, action: 'refund', payment: p.id, amountCents: 12000, expectedRefundedCents: 0 });
    g = await get(f, 'nina');
    assert.deepEqual([g.balance.availableCents, g.balance.owedCents], [0, 7000]);
    await payFor(f, await visit(f));
    await payFor(f, await visit(f));
    assert.equal((await get(f, 'nina')).balance.availableCents, 2 * 6780 - 7000);
  } finally { await cleanup('led1'); }
});

test('the owner adds pay for somebody with no chair, who cashes it out; a mistake is taken back', { skip }, async () => {
  const f = await setup('led2');
  const s = bank();
  try {
    const add = { action: 'staff-pay', staffId: f.users.desk.id, amountCents: 15000, note: 'Week of Dec 1', requestId: randomUUID() };
    for (const who of ['desk', 'nina', 'manager']) assert.equal((await post(f, who, add)).status, 403, who);
    const r = await post(f, 'owner', add);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    await post(f, 'owner', add);
    const other = await post(f, 'owner', { ...add, amountCents: 100, requestId: randomUUID() });
    const { staffPay } = other.body;
    assert.equal(staffPay.people.find((x) => x.id === f.users.desk.id).balanceCents, 15100);
    const wrong = staffPay.entries.find((e) => e.amountCents === 100);
    assert.equal((await post(f, 'owner', { action: 'staff-pay-undo', entryId: wrong.id })).status, 200);
    assert.equal((await post(f, 'owner', { action: 'staff-pay-undo', entryId: wrong.id })).body.code, 'UNDONE');
    const g = await get(f, 'desk');
    assert.deepEqual([g.balance.availableCents, g.staffPay], [15000, null]);
    assert.ok((await get(f, 'owner')).staffPay.people.length);
    assert.equal((await post(f, 'desk', { action: 'cashout' })).body.balance.availableCents, 14900, 'the first is $1');
    assert.equal((await post(f, 'desk', { action: 'cashout' })).body.balance.availableCents, 0);
    assert.deepEqual([...s.made.values()].map((t) => [t.destination, t.amount]), [['acct_zz_tp_desk', 100], ['acct_zz_tp_desk', 14900]]);
  } finally { await cleanup('led2'); }
});

test("a chair switched off with no visits does not stop somebody's added pay", { skip }, async () => {
  const f = await setup('led4');
  bank();
  try {
    await f.db.query(
      `INSERT INTO stylists (tenant_id, slug, name, staff_user_id, active) VALUES ($1::uuid, 'zz-tp-led4-desk', 'ZZ TP desk', $2::uuid, false)`,
      [f.t.id, f.users.desk.id]);
    const r = await post(f, 'owner', { action: 'staff-pay', staffId: f.users.desk.id, amountCents: 5000, requestId: randomUUID() });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.staffPay.people.find((x) => x.id === f.users.desk.id)?.balanceCents, 5000);
    assert.equal((await post(f, 'desk', { action: 'cashout' })).body.balance.availableCents, 4900);
    assert.equal((await post(f, 'desk', { action: 'cashout' })).body.balance.availableCents, 0);
  } finally { await cleanup('led4'); }
});

test('nobody is removed with money still to cash out until the owner has said so', { skip }, async () => {
  const f = await setup('led5');
  bank();
  const remove = (o = {}) => call(f.cookie.owner, 'POST', 'team', { id: f.users.nina.id, action: 'delete', ...o });
  try {
    // An hour ago, not "today plus a few minutes": just after midnight those
    // are still to come, and removal is refused for them (HAS_APPOINTMENTS)
    // before the balance is ever asked (Boss and Chief, 2026-12-08).
    await payFor(f, await visit(f, 'nina', 10000, { at: new Date(Date.now() - 3600e3).toISOString() }));
    const no = await remove();
    assert.deepEqual([no.status, no.body.code, no.body.balanceCents], [409, 'HAS_BALANCE', 6780]);
    assert.match(no.body.error, /\$67\.80/);
    const { rows: [still] } = await f.db.query('SELECT active, removed_at FROM stylists WHERE id = $1::uuid', [f.chairs.nina.id]);
    assert.deepEqual(still, { active: true, removed_at: null });
    const yes = await remove({ leaveBalance: true });
    assert.equal(yes.status, 200, JSON.stringify(yes.body));
    assert.equal((await call(f.cookie.owner, 'POST', 'team', { id: f.users.rosa.id, action: 'delete' })).status, 200, 'nothing owed, nothing asked');
  } finally { await cleanup('led5'); }
});

test('switched off, Payroll reads the same balance, and booked visits are not owed', { skip }, async () => {
  const f = await setup('led3');
  bank();
  delete process.env.TICKET_CHECKOUT;
  try {
    await visit(f);
    const g = await get(f, 'nina');
    assert.deepEqual(Object.keys(g), ['balance', 'earnings', 'stripe', 'history', 'team', 'canDecide', 'ledger', 'staffPay']);
    assert.deepEqual(g.balance, { hasChair: true, earnedCents: 0, paidCents: 0, pendingCents: 0, availableCents: 0, owedCents: 0, settling: 0, aheadCents: 0, capCents: 100 });
    assert.equal(g.staffPay, null);
    assert.equal((await post(f, 'nina', { action: 'cashout', amount: 10 })).body.code, 'OVER_BALANCE');
    assert.equal((await f.db.query('SELECT count(*)::int AS n FROM cashout_requests WHERE tenant_id = $1::uuid', [f.t.id])).rows[0].n, 0);
    assert.equal((await post(f, 'owner', { action: 'staff-pay', staffId: f.users.desk.id, amountCents: 100, requestId: randomUUID() })).body.code, 'CHECKOUT_OFF');
  } finally { process.env.TICKET_CHECKOUT = 'on'; await cleanup('led3'); }
});
