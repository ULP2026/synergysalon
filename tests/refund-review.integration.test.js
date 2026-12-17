/**
 * Every refund is reviewed first (RJ, 2026-12-17): whoever presses Refund
 * asks, with an amount and a reason, and nothing moves; the owner or an admin
 * approves or declines it in Fees to review, and only Approve sends money
 * back, once (refund-requests.js). Through the real staff router with a
 * stand-in Stripe, for a ticket's payment and for a no-show fee alike.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';

import { call, cleanup, noStripe, quietEnv, setup, signed, stripe, visit, written } from './ticket-fixtures.js';

const skip = process.env.DATABASE_URL ? false : 'DATABASE_URL is not set';
let restore;
before(() => { restore = quietEnv(); });
after(() => { restore(); noStripe(); });

const post = (f, who, a, body) => call(f.cookie[who], 'POST', 'checkout', { ref: a.ref, ...body });
const look = async (f, who, a) => (await call(f.cookie[who], 'GET', `checkout?ref=${a.ref}`)).body;
const payCard = (f, a) => post(f, 'nina', a, {
  action: 'pay', requestId: randomUUID(), method: 'card', card: 'client', last4: '4242', tipCents: 2000, totalCents: 12000, authorized: true, consent: signed(12000),
});
const ask = (f, who, a, payment, o = {}) => post(f, who, a, {
  action: 'refund', payment, amountCents: 5000, expectedRefundedCents: 0, reason: 'ZZ the color did not take', ...o,
});
const list = async (f, who, which = 'pending') => (await call(f.cookie[who], 'GET', `money?fees=${which}`)).body;
const decide = (f, who, refund, action) => call(f.cookie[who], 'PATCH', 'money', { refund, action });

async function paidVisit(key) {
  const f = await setup(key);
  const s = stripe();
  const a = await visit(f);
  const p = (await payCard(f, a)).body.payment;
  return { f, s, a, p };
}

test('a stylist asks, nothing moves, and the owner approves it once', { skip }, async () => {
  const { f, s, a, p } = await paidVisit('rr1');
  try {
    const before = await written(f, p.id);
    const r = await ask(f, 'nina', a, p.id);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual([r.body.refund.status, r.body.refund.amountCents, r.body.refund.reason, r.body.refund.askedBy],
      ['pending', 5000, 'ZZ the color did not take', 'ZZ TP nina']);
    assert.equal(s.refunds.length, 0);
    assert.deepEqual(await written(f, p.id), before);

    // The ticket says it waits, and the review list has who, what and why.
    const t = await look(f, 'nina', a);
    assert.deepEqual([t.refunds.length, t.refunds[0].paymentId, t.refunds[0].status], [1, p.id, 'pending']);
    const l = await list(f, 'owner');
    assert.equal(l.canApproveRefunds, true);
    assert.deepEqual(l.refunds.map((x) => [x.client, x.amountCents, x.totalCents, x.reason, x.askedBy, x.kind]),
      [['ZZ TP Client', 5000, 12000, 'ZZ the color did not take', 'ZZ TP nina', 'visit']]);

    const id = r.body.refund.id;
    const both = await Promise.all([decide(f, 'owner', id, 'approve'), decide(f, 'owner', id, 'approve')]);
    assert.ok(both.some((x) => x.status === 200), JSON.stringify(both.map((x) => x.body)));
    assert.equal(s.refunds.length, 1);
    assert.equal(s.refunds[0].amount, 5000);
    const again = await decide(f, 'owner', id, 'approve');
    assert.deepEqual([again.status, again.body.code], [409, 'REFUND_STATE']);
    assert.equal(s.refunds.length, 1);
    assert.equal((await written(f, p.id)).p.refunded_cents, 5000);

    assert.equal((await list(f, 'owner')).refunds.length, 0);
    const done = (await list(f, 'owner', 'recent')).refunds;
    assert.deepEqual(done.map((x) => [x.status, x.decidedBy]), [['approved', 'ZZ TP owner']]);
  } finally { await cleanup('rr1'); }
});

test('declined, the payment stays as it was, and it can be asked for again', { skip }, async () => {
  const { f, s, a, p } = await paidVisit('rr2');
  try {
    const id = (await ask(f, 'nina', a, p.id)).body.refund.id;
    const before = await written(f, p.id);
    const no = await decide(f, 'owner', id, 'decline');
    assert.deepEqual([no.status, no.body.refund.status, no.body.refund.decidedBy], [200, 'declined', 'ZZ TP owner']);
    assert.deepEqual(await written(f, p.id), before);
    assert.equal(s.refunds.length, 0);
    const late = await decide(f, 'owner', id, 'approve');
    assert.deepEqual([late.status, late.body.code], [409, 'REFUND_STATE']);
    assert.equal(s.refunds.length, 0);
    assert.equal((await ask(f, 'nina', a, p.id)).status, 200);
  } finally { await cleanup('rr2'); }
});

test('the owner goes through the same list, and only the owner or an admin decides', { skip }, async () => {
  const { f, s, a, p } = await paidVisit('rr3');
  try {
    const mine = await ask(f, 'owner', a, p.id);
    assert.equal(mine.body.refund.status, 'pending');
    assert.equal(s.refunds.length, 0);
    for (const who of ['nina', 'manager', 'desk', 'rosa']) {
      for (const action of ['approve', 'decline']) {
        assert.ok([403, 404].includes((await decide(f, who, mine.body.refund.id, action)).status), `${who} ${action}`);
      }
    }
    assert.equal(s.refunds.length, 0);
    // A stylist sees the ones in their own chair and no others.
    const nina = await list(f, 'nina');
    assert.deepEqual([nina.refunds.length, nina.canApproveRefunds], [1, false]);
    assert.equal((await list(f, 'rosa')).refunds.length, 0);
    assert.equal((await ask(f, 'rosa', a, p.id)).status, 404);
    assert.equal((await decide(f, 'owner', mine.body.refund.id, 'approve')).status, 200);
    assert.equal(s.refunds.length, 1);
  } finally { await cleanup('rr3'); }
});

test('what cannot be asked: no reason, too much, a stale screen, twice at once', { skip }, async () => {
  const { f, a, p } = await paidVisit('rr4');
  try {
    assert.equal((await ask(f, 'nina', a, p.id, { reason: '  ' })).status, 400);
    assert.equal((await ask(f, 'nina', a, p.id, { reason: undefined })).status, 400, 'an old tab, which refunded at once');
    assert.equal((await ask(f, 'nina', a, p.id, { amountCents: 0 })).status, 400);
    assert.equal((await ask(f, 'nina', a, p.id, { amountCents: 12001 })).status, 400);
    assert.equal((await ask(f, 'nina', a, p.id, { expectedRefundedCents: 100 })).body.code, 'REFUND_CHANGED');
    assert.equal((await ask(f, 'nina', a, randomUUID())).status, 404);
    const two = await Promise.all([ask(f, 'nina', a, p.id), ask(f, 'owner', a, p.id)]);
    assert.deepEqual(two.map((x) => x.status).sort(), [200, 409]);
    assert.equal(two.find((x) => x.status === 409).body.code, 'REFUND_WAITING');
  } finally { await cleanup('rr4'); }
});

test("Stripe's answer lost: it stays waiting, cannot be declined, and Approve again never refunds twice", { skip }, async () => {
  const { f, s, a, p } = await paidVisit('rr5');
  try {
    const id = (await ask(f, 'nina', a, p.id)).body.refund.id;
    s.loseAnswer = (c) => c.path === '/refunds';
    assert.equal((await decide(f, 'owner', id, 'approve')).status, 502);
    const waiting = (await list(f, 'owner')).refunds[0];
    assert.deepEqual([waiting.status, waiting.checking], ['pending', true]);
    const no = await decide(f, 'owner', id, 'decline');
    assert.deepEqual([no.status, no.body.code], [409, 'REFUND_CHECKING']);
    const yes = await decide(f, 'owner', id, 'approve');
    assert.deepEqual([yes.status, yes.body.refund.status], [200, 'approved']);
    assert.equal(s.refunds.length, 1);
    assert.equal((await written(f, p.id)).p.refunded_cents, 5000);
  } finally { await cleanup('rr5'); }
});

test('Stripe refusing the refund leaves it waiting, to try again or decline', { skip }, async () => {
  const { f, s, a, p } = await paidVisit('rr6');
  try {
    const id = (await ask(f, 'nina', a, p.id)).body.refund.id;
    s.refuseRefund = 'Insufficient balance';
    assert.equal((await decide(f, 'owner', id, 'approve')).body.code, 'REFUND_REFUSED');
    const row = (await list(f, 'owner')).refunds[0];
    assert.deepEqual([row.status, row.checking, row.decidedBy], ['pending', false, null]);
    assert.equal((await decide(f, 'owner', id, 'decline')).status, 200);
    assert.equal(s.refunds.length, 0);
  } finally { await cleanup('rr6'); }
});

test("a refund made in Stripe meanwhile: the request no longer fits, so approving it sends nothing", { skip }, async () => {
  const { f, s, a, p } = await paidVisit('rr7');
  try {
    const id = (await ask(f, 'nina', a, p.id)).body.refund.id;
    [...s.charges.values()][0].amount_refunded = 2000;
    const r = await decide(f, 'owner', id, 'approve');
    assert.deepEqual([r.status, r.body.code], [409, 'REFUND_CHANGED']);
    assert.equal(s.refunds.length, 0);
    const row = (await list(f, 'owner')).refunds[0];
    assert.deepEqual([row.stale, row.checking], [true, false]);
    assert.equal((await decide(f, 'owner', id, 'approve')).body.code, 'REFUND_CHANGED');
    assert.equal(s.refunds.length, 0);
    assert.equal((await decide(f, 'owner', id, 'decline')).status, 200);
  } finally { await cleanup('rr7'); }
});

test('cash: approving it records the refund, without Stripe', { skip }, async () => {
  const f = await setup('rr8');
  const s = stripe();
  try {
    const a = await visit(f);
    const p = (await post(f, 'nina', a, { action: 'pay', requestId: randomUUID(), method: 'cash', keptBy: 'salon', tipCents: 0, totalCents: 10000 })).body.payment;
    const r = await ask(f, 'nina', a, p.id, { amountCents: 10000 });
    assert.equal((await list(f, 'owner')).refunds[0].method, 'cash');
    assert.equal((await written(f, p.id)).p.status, 'paid');
    assert.equal((await decide(f, 'owner', r.body.refund.id, 'approve')).status, 200);
    assert.equal((await written(f, p.id)).p.status, 'refunded');
    assert.equal(s.calls.length, 0);
  } finally { await cleanup('rr8'); }
});

test("another salon's request is not there", { skip }, async () => {
  const { f, s, a, p } = await paidVisit('rr9');
  const g = await setup('rrx');
  try {
    const id = (await ask(f, 'nina', a, p.id)).body.refund.id;
    for (const action of ['approve', 'decline']) assert.equal((await decide(g, 'owner', id, action)).status, 404);
    assert.equal((await list(g, 'owner')).refunds.length, 0);
    assert.equal((await decide(f, 'owner', 'nonsense', 'approve')).status, 404);
    assert.equal((await decide(f, 'owner', id, 'constructor')).status, 400);
    assert.equal(s.refunds.length, 0);
  } finally { await cleanup('rr9'); await cleanup('rrx'); }
});
