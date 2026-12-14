/**
 * What Cash Out may pay (Chief, 2026-12-07, before STRIPE_PAYOUTS goes on
 * for anyone): only card-paid tickets from go-live forward. Past visits,
 * booked or paid in cash, and anything charged before go-live never show as
 * owed, whichever way TICKET_CHECKOUT is set. Go-live is PAYOUTS_FROM, a
 * timestamp with its offset; unset or unreadable, nothing is payable.
 *
 * And the first cash out is $1 at most, per person: Cash Me Out pays $1, a
 * Partial Cashout above $1 is refused, and the cap lifts once a $1 cash out
 * has been read back from Stripe as paid.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';

import { arrange, call, cleanup, noStripe, quietEnv, setup, signed, stripe, visit } from './ticket-fixtures.js';

const skip = process.env.DATABASE_URL ? false : 'DATABASE_URL is not set';
let restore;
before(() => { restore = quietEnv(); });
after(() => { restore(); noStripe(); });

/** `slow` holds each new transfer back, so a second press arrives while the first is still on its way. */
function bank({ slow = 0 } = {}) {
  const made = new Map();
  return stripe({
    made,
    async other({ method, path, params, key }) {
      if (slow && method === 'POST' && path === '/transfers') await new Promise((r) => { setTimeout(r, slow); });
      // Stripe-hosted onboarding: a new Express account, and the link to finish it.
      if (method === 'POST' && path === '/accounts') return { id: `acct_zz_made_${randomUUID().slice(0, 8)}` };
      if (method === 'POST' && path === '/account_links') return { url: `https://connect.stripe.test/setup/${params.account}` };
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
const pay = (f, a, o = {}) => call(f.cookie.owner, 'POST', 'checkout', {
  ref: a.ref, action: 'pay', requestId: randomUUID(), method: 'card', card: 'client', last4: '4242', tipCents: 2000, totalCents: 12000, authorized: true, consent: signed(o.totalCents ?? 12000), ...o,
});
const written = async (f) => Number((await f.db.query(
  'SELECT COALESCE(sum(amount_cents), 0)::int AS c FROM balance_entries WHERE stylist_id = $1::uuid', [f.chairs.nina.id])).rows[0].c);
// Go-live a minute ago; "before go-live" is a day before that.
const LIVE = () => new Date(Date.now() - 60e3).toISOString();
const BEFORE = () => new Date(Date.now() - 86400e3).toISOString();
const withFrom = async (value, fn) => {
  const was = process.env.PAYOUTS_FROM;
  if (value === undefined) delete process.env.PAYOUTS_FROM; else process.env.PAYOUTS_FROM = value;
  try { return await fn(); } finally { if (was === undefined) delete process.env.PAYOUTS_FROM; else process.env.PAYOUTS_FROM = was; }
};

test('booked visits that happened are never a balance, with checkout off or on', { skip }, async () => {
  const f = await setup('pay0');
  bank();
  try {
    await visit(f, 'nina', 10000);
    await visit(f, 'nina', 25000);
    delete process.env.TICKET_CHECKOUT;
    try {
      const g = await get(f, 'nina');
      assert.equal(g.balance.availableCents, 0, 'checkout off: the booked value is not owed');
      assert.deepEqual([g.earnings.count, g.earnings.rows], [0, []]);
      assert.equal(g.ledger, true, 'the console draws the ledger figures either way');
      const r = await post(f, 'nina', { action: 'cashout' });
      assert.deepEqual([r.status, r.body.error], [400, 'There is nothing to cash out yet.']);
    } finally { process.env.TICKET_CHECKOUT = 'on'; }
    assert.equal((await get(f, 'nina')).balance.availableCents, 0, 'checkout on: still nothing');
  } finally { await cleanup('pay0'); }
});

test('a cash or outside-card ticket adds nothing to what Cash Out may pay', { skip }, async () => {
  const f = await setup('pay1');
  bank();
  try {
    assert.equal((await pay(f, await visit(f), { method: 'cash', keptBy: 'salon', card: undefined, last4: undefined })).status, 200);
    assert.equal((await pay(f, await visit(f), { method: 'outside_card', keptBy: 'salon', card: undefined, last4: undefined })).status, 200);
    assert.ok(await written(f) > 0, 'the ledger still records the share');
    const g = await get(f, 'nina');
    assert.deepEqual([g.balance.availableCents, g.earnings.totalCents, g.earnings.rows.length], [0, 0, 0]);
  } finally { await cleanup('pay1'); }
});

test("cash the stylist kept still takes the salon's share off what a card ticket earned", { skip }, async () => {
  // Luis's rule (Karen's guide): cash kept by the stylist is already theirs,
  // so only the salon's share of it comes off. Leaving it out would pay that
  // share out of the card money.
  const f = await setup('pay9');
  bank();
  try {
    await pay(f, await visit(f));
    const before = await written(f);
    assert.equal((await pay(f, await visit(f), { method: 'cash', keptBy: 'stylist', card: undefined, last4: undefined })).status, 200);
    const salonShare = (await written(f)) - before;
    assert.ok(salonShare < 0, 'the ledger takes the salon\'s share off');
    const g = await get(f, 'nina');
    assert.equal(g.balance.availableCents, 6780 + salonShare);
    assert.equal(g.earnings.totalCents, g.balance.earnedCents, 'and the list says so');
    assert.equal(g.earnings.rows.length, 2);
  } finally { await cleanup('pay9'); }
});

test('a card ticket charged before go-live is not owed; one charged after it is', { skip }, async () => {
  const f = await setup('pay2');
  bank();
  try {
    const old = await visit(f);
    await pay(f, old);
    await f.db.query("UPDATE visit_payments SET charged_at = $2::timestamptz, authorized_at = $2::timestamptz WHERE appointment_id = $1::uuid", [old.id, BEFORE()]);
    await withFrom(LIVE(), async () => {
      let g = await get(f, 'nina');
      assert.deepEqual([g.balance.availableCents, g.balance.earnedCents, g.earnings.rows.length], [0, 0, 0]);
      const a = await visit(f);
      await pay(f, a);
      g = await get(f, 'nina');
      assert.deepEqual([g.balance.earnedCents, g.balance.availableCents], [6780, 6780]);
      assert.deepEqual(g.earnings.rows.map((x) => [x.ref, x.cents]), [[a.ref, 6780]]);
      assert.equal(g.earnings.totalCents, 6780, 'the list adds up to the balance');
    });
  } finally { await cleanup('pay2'); }
});

test('with no go-live set, or one that is not a full timestamp with its offset, nothing is payable', { skip }, async () => {
  const f = await setup('pay3');
  bank();
  try {
    await pay(f, await visit(f));
    for (const v of [undefined, '', 'yesterday', '2026-12-08']) {
      await withFrom(v, async () => {
        const g = await get(f, 'nina');
        assert.equal(g.balance.availableCents, 0, `PAYOUTS_FROM=${JSON.stringify(v)}`);
        assert.equal((await post(f, 'nina', { action: 'cashout' })).status, 400);
      });
    }
    assert.equal((await get(f, 'nina')).balance.availableCents, 6780, 'and with it set, the card ticket counts');
  } finally { await cleanup('pay3'); }
});

test('pay the owner adds after go-live counts; an undo of pay from before it does not go below what was counted', { skip }, async () => {
  const f = await setup('pay4');
  bank();
  try {
    const add = (cents) => post(f, 'owner', { action: 'staff-pay', staffId: f.users.desk.id, amountCents: cents, requestId: randomUUID() });
    await add(4000);
    await f.db.query("UPDATE balance_entries SET created_at = $2::timestamptz WHERE staff_user_id = $1::uuid", [f.users.desk.id, BEFORE()]);
    const early = (await f.db.query('SELECT id FROM balance_entries WHERE staff_user_id = $1::uuid', [f.users.desk.id])).rows[0].id;
    await withFrom(LIVE(), async () => {
      assert.equal((await get(f, 'desk')).balance.availableCents, 0);
      await add(2500);
      assert.equal((await get(f, 'desk')).balance.availableCents, 2500);
      assert.equal((await post(f, 'owner', { action: 'staff-pay-undo', entryId: early })).status, 200);
      assert.equal((await get(f, 'desk')).balance.availableCents, 2500, 'the early pay and its undo are both outside');
    });
  } finally { await cleanup('pay4'); }
});

test('the first cash out is $1 at most; once it is paid, the rest can be cashed out', { skip }, async () => {
  const f = await setup('pay5');
  const s = bank();
  try {
    await pay(f, await visit(f));
    let g = await get(f, 'nina');
    assert.deepEqual([g.balance.availableCents, g.balance.capCents], [6780, 100]);

    let r = await post(f, 'nina', { action: 'cashout', amount: 2 });
    assert.deepEqual([r.status, r.body.code], [400, 'FIRST_CAP']);
    assert.match(r.body.error, /first cash out can be \$1\.00 at most/i);
    assert.equal(s.made.size, 0, 'Stripe was not asked');

    r = await post(f, 'nina', { action: 'cashout' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual([r.body.amountCents, r.body.balance.availableCents, r.body.balance.capCents], [100, 6680, null]);
    assert.equal([...s.made.values()][0].amount, 100);

    r = await post(f, 'nina', { action: 'cashout' });
    assert.deepEqual([r.status, r.body.amountCents, r.body.balance.availableCents], [200, 6680, 0]);
    const { rows } = await f.db.query(
      "SELECT amount_cents, from_ledger, stylist_id FROM cashout_requests WHERE tenant_id = $1::uuid AND status = 'paid' ORDER BY created_at", [f.t.id]);
    assert.deepEqual(rows.map((x) => [x.amount_cents, x.from_ledger, x.stylist_id]), [[100, true, f.chairs.nina.id], [6680, true, f.chairs.nina.id]]);
  } finally { await cleanup('pay5'); }
});

test('a refused first cash out leaves the cap on; one still held stops the next until it is paid', { skip }, async () => {
  const f = await setup('pay6');
  bank();
  try {
    await pay(f, await visit(f));
    await f.db.query(
      `INSERT INTO cashout_requests (tenant_id, staff_user_id, staff_name, amount_cents, status, from_ledger, stylist_id)
       VALUES ($1::uuid, $2::uuid, 'ZZ', 100, 'failed', true, $3::uuid)`,
      [f.t.id, f.users.nina.id, f.chairs.nina.id]);
    let g = await get(f, 'nina');
    assert.deepEqual([g.balance.availableCents, g.balance.capCents], [6780, 100], 'refused: nothing reached the bank');
    assert.equal((await post(f, 'nina', { action: 'cashout', amount: 5 })).body.code, 'FIRST_CAP');

    const { rows: [held] } = await f.db.query(
      `INSERT INTO cashout_requests (tenant_id, staff_user_id, staff_name, amount_cents, status, from_ledger, stylist_id)
       VALUES ($1::uuid, $2::uuid, 'ZZ', 100, 'processing', true, $3::uuid) RETURNING id`,
      [f.t.id, f.users.nina.id, f.chairs.nina.id]);
    g = await get(f, 'nina');
    assert.deepEqual([g.balance.availableCents, g.balance.capCents], [6680, 0]);
    for (const body of [{ action: 'cashout' }, { action: 'cashout', amount: 1 }]) {
      const r = await post(f, 'nina', body);
      assert.deepEqual([r.status, r.body.code], [400, 'FIRST_PENDING'], JSON.stringify(body));
    }
    await f.db.query("UPDATE cashout_requests SET status = 'paid' WHERE id = $1::uuid", [held.id]);
    g = await get(f, 'nina');
    assert.deepEqual([g.balance.availableCents, g.balance.capCents], [6680, null], 'paid: the cap is lifted');
  } finally { await cleanup('pay6'); }
});

test('two first cash outs pressed at once send $1 once', { skip }, async () => {
  const f = await setup('pay8');
  const s = bank({ slow: 300 });
  try {
    await pay(f, await visit(f));
    const two = await Promise.all([post(f, 'nina', { action: 'cashout' }), post(f, 'nina', { action: 'cashout' })]);
    assert.deepEqual(two.map((r) => r.status).sort(), [200, 400]);
    assert.equal(s.made.size, 1);
    assert.equal([...s.made.values()][0].amount, 100);
    assert.equal(two.find((r) => r.status === 400).body.code, 'FIRST_PENDING');
  } finally { await cleanup('pay8'); }
});

test('a cash out paid before go-live does not lift the cap or take from the new balance', { skip }, async () => {
  const f = await setup('pay7');
  bank();
  try {
    await pay(f, await visit(f));
    await f.db.query(
      `INSERT INTO cashout_requests (tenant_id, staff_user_id, staff_name, amount_cents, status, from_ledger, stylist_id, created_at)
       VALUES ($1::uuid, $2::uuid, 'ZZ', 500, 'paid', true, $3::uuid, $4::timestamptz)`,
      [f.t.id, f.users.nina.id, f.chairs.nina.id, BEFORE()]);
    await withFrom(LIVE(), async () => {
      const g = await get(f, 'nina');
      assert.deepEqual([g.balance.availableCents, g.balance.paidCents, g.balance.capCents], [6780, 0, 100]);
    });
  } finally { await cleanup('pay7'); }
});

test("an Owner login whose own chair is linked to it sees that chair's balance, connects Stripe and cashes out (Dina's case)", { skip }, async () => {
  // Dina's Owner login is linked straight to her chair (2026-12-07). Payroll
  // finds a person's chairs as fees do (decidingChairIds), not by "sees the
  // whole salon", so the owner's own share is theirs to cash out.
  const f = await setup('pay10');
  const s = bank();
  try {
    const { rows: [chair] } = await f.db.query(
      `INSERT INTO stylists (tenant_id, slug, name, staff_user_id, active, service_details)
       VALUES ($1::uuid, 'zz-tp-pay10-owner', 'ZZ TP owner', $2::uuid, true, '{"lunch": false}'::jsonb) RETURNING id, slug`,
      [f.t.id, f.users.owner.id]);
    f.chairs.owner = chair;
    await arrange(f, 'owner', { payType: 'commission', stylistPct: 100 });
    assert.equal((await pay(f, await visit(f, 'owner'))).status, 200);
    const g = await get(f, 'owner');
    assert.ok(g.balance.hasChair);
    assert.ok(g.balance.availableCents > 0, JSON.stringify(g.balance));
    assert.equal(g.balance.capCents, 100);
    assert.equal(g.earnings.rows.length, 1);
    assert.equal((await get(f, 'nina')).balance.availableCents, 0, "and nobody else's");

    // Chief, 2026-12-07: and the Owner login itself runs Stripe-hosted
    // onboarding and the cash out, so no second login is needed.
    let r = await post(f, 'owner', { action: 'connect' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.match(r.body.url, /^https:\/\/connect\.stripe\.test\/setup\/acct_zz_made_/);
    const { rows: [u] } = await f.db.query('SELECT stripe_account_id FROM staff_users WHERE id = $1::uuid', [f.users.owner.id]);
    assert.ok(u.stripe_account_id, 'the account is kept on the Owner login');
    r = await post(f, 'owner', { action: 'cashout' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.amountCents, 100, 'the first cash out is $1');
    const sent = [...s.made.values()];
    assert.deepEqual([sent.length, sent[0].amount, sent[0].destination], [1, 100, u.stripe_account_id]);
  } finally { await cleanup('pay10'); }
});
