/**
 * Stripe's webhook for payments taken at checkout: what it says is booked
 * once, whatever order it arrives in, and a fee's events still go to the fee.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';

import { setFeeReadWaitsForTests } from '../api/_lib/settlement.js';
import { call, cleanup, eventId, hook, mailbox, noStripe, quietEnv, setup, signed, stripe, visit, written } from './ticket-fixtures.js';

const skip = process.env.DATABASE_URL ? false : 'DATABASE_URL is not set';
let restore;
before(() => { restore = quietEnv(); setFeeReadWaitsForTests([1, 1]); });
after(() => { restore(); noStripe(); setFeeReadWaitsForTests(null); });

const pay = (f, a, o = {}) => call(f.cookie.nina, 'POST', 'checkout', {
  ref: a.ref, action: 'pay', requestId: randomUUID(), method: 'card', card: 'client', last4: '4242', tipCents: 2000, totalCents: 12000, authorized: true, consent: signed(o.totalCents ?? 12000), ...o,
});
const only = (map) => [...map.values()].at(-1);
const result = async (...a) => { const r = await hook(...a); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body.result; };

test("Stripe's word finishes a payment whose answer was lost, once", { skip }, async () => {
  const f = await setup('hook1');
  const s = stripe();
  try {
    const a = await visit(f);
    s.loseAnswer = (c) => c.path === '/payment_intents';
    const { body: { payment } } = await pay(f, a);
    assert.equal(payment.status, 'charging');
    const pi = only(s.intents);
    const id = eventId();
    assert.equal(await result('payment_intent.succeeded', pi, id), 'settled');
    assert.equal((await hook('payment_intent.succeeded', pi, id)).body.duplicate, true);
    assert.equal(await result('payment_intent.succeeded', pi), 'settled');
    const w = await written(f, payment.id);
    assert.deepEqual([w.p.status, w.p.payment_intent_id, w.entries], ['paid', pi.id, [['visit', 6780]]]);
  } finally { await cleanup('hook1'); }
});

test("a charge Stripe has not costed is paid at once, and its share follows charge.updated", { skip }, async () => {
  const f = await setup('hook2');
  const s = stripe({ feeLate: true });
  try {
    const a = await visit(f);
    const { body } = await pay(f, a);
    assert.equal(body.ok, true);
    assert.deepEqual((await written(f, body.payment.id)).entries, []);
    assert.equal((await hook('payment_intent.succeeded', only(s.intents))).status, 500, 'not yet: Stripe sends it again');
    s.feeArrives();
    assert.equal(await result('charge.updated', only(s.charges)), 'settled');
    assert.equal(await result('charge.updated', only(s.charges)), 'already');
    assert.deepEqual((await written(f, body.payment.id)).entries, [['visit', 6780]]);
  } finally { await cleanup('hook2'); }
});

test('a late refusal changes nothing that was paid, and one still going is marked', { skip }, async () => {
  const f = await setup('hook3');
  const s = stripe();
  try {
    const a = await visit(f);
    const { body: { payment } } = await pay(f, a);
    assert.equal(await result('payment_intent.payment_failed', { ...only(s.intents), status: 'requires_payment_method' }), 'already');
    assert.equal((await written(f, payment.id)).p.status, 'paid');

    const b = await visit(f);
    s.dropBefore = (c) => c.method === 'POST' && c.path === '/payment_intents';
    const { body: { payment: p2 } } = await pay(f, b);
    const failed = { id: 'pi_zz_tp_failed', object: 'payment_intent', status: 'requires_payment_method', amount: 12000, currency: 'usd',
      metadata: { payment: p2.id, booking: b.id, stylist: f.chairs.nina.id, tenant: f.t.id }, last_payment_error: { code: 'card_declined', message: 'Your card was declined.' } };
    s.intents.set(failed.id, failed);
    assert.equal(await result('payment_intent.payment_failed', failed), 'failed');
    const w = await written(f, p2.id);
    assert.deepEqual([w.p.status, w.p.error], ['failed', 'Your card was declined.']);
    // Another salon's id in the metadata finds nothing.
    assert.equal(await result('payment_intent.succeeded', { ...failed, status: 'succeeded', metadata: { ...failed.metadata, tenant: randomUUID() }, id: 'pi_zz_tp_other' }), 'ignored');
  } finally { await cleanup('hook3'); }
});

test('money that arrives for a try given up on: paid if the visit is not, else the salon is told once', { skip }, async () => {
  const f = await setup('hook4');
  const s = stripe();
  const box = mailbox();
  try {
    for (const other of [false, true]) {
      const a = await visit(f);
      s.loseAnswer = (c) => c.path === '/payment_intents';
      const { body: { payment } } = await pay(f, a);
      await f.db.query("UPDATE visit_payments SET status = 'failed' WHERE id = $1::uuid", [payment.id]);
      if (other) await pay(f, a, { method: 'cash', keptBy: 'salon' });
      box.mails.length = 0;
      const got = await result('payment_intent.succeeded', only(s.intents));
      await hook('payment_intent.succeeded', only(s.intents));
      const w = await written(f, payment.id);
      const alerts = box.mails.filter((m) => /needs a look/.test(m.subject)).length;
      assert.deepEqual([got, w.p.status, w.balance, alerts], other ? ['paid_twice', 'failed', 0, 1] : ['settled', 'paid', 6780, 0]);
    }
  } finally { box.restore(); await cleanup('hook4'); }
});

test("a refund made in Stripe's own dashboard is booked by the difference", { skip }, async () => {
  const f = await setup('hook5');
  const s = stripe();
  try {
    const a = await visit(f);
    const { body: { payment } } = await pay(f, a);
    const ch = only(s.charges);
    ch.amount_refunded = 6000;
    assert.equal(await result('charge.refunded', ch), 'refund');
    assert.equal(await result('charge.refunded', ch), 'already');
    assert.equal((await written(f, payment.id)).balance, 2000 - 220 + 2000);
    // One the app made is not booked again by its own webhook.
    await call(f.cookie.owner, 'POST', 'checkout', { ref: a.ref, action: 'refund', payment: payment.id, amountCents: 6000, expectedRefundedCents: 6000 });
    assert.equal(await result('charge.refunded', ch), 'already');
    const w = await written(f, payment.id);
    assert.deepEqual([w.p.status, w.balance], ['refunded', -220]);
  } finally { await cleanup('hook5'); }
});

test('a dispute holds the share until it is decided; lost, it is taken back with its fee if the stylist carries it', { skip }, async () => {
  for (const [key, payer] of [['hook6', 'salon'], ['hook7', 'stylist']]) {
    const f = await setup(key, { paySettings: { disputeFeePayer: payer } });
    const s = stripe();
    try {
      const a = await visit(f);
      const { body: { payment } } = await pay(f, a);
      const ch = only(s.charges);
      const dp = { id: 'dp_zz_tp', object: 'dispute', status: 'needs_response', charge: ch.id, payment_intent: ch.payment_intent, balance_transactions: [{ fee: 1500 }] };
      s.disputes[dp.id] = dp;
      const bal = async () => { const w = await written(f, payment.id); return [w.p.status, w.balance]; };
      assert.equal(await result('charge.dispute.created', dp), 'disputed');
      assert.deepEqual(await bal(), ['disputed', 0]);
      const no = await call(f.cookie.owner, 'POST', 'checkout', { ref: a.ref, action: 'refund', payment: payment.id, amountCents: 100, expectedRefundedCents: 0 });
      assert.equal(no.body.code, 'PAYMENT_STATE');
      assert.equal((await pay(f, a)).body.code, 'DISPUTED');
      // Won: back as it was. An open event arriving late does not freeze it again.
      s.disputes[dp.id] = { ...dp, status: 'won' };
      assert.equal(await result('charge.dispute.closed', s.disputes[dp.id]), 'won');
      assert.deepEqual(await bal(), ['paid', 6780]);
      assert.equal(await result('charge.dispute.created', dp), 'closed_already');
      // Lost, however often it is said.
      s.disputes[dp.id] = { ...dp, status: 'lost' };
      assert.equal(await result('charge.dispute.closed', s.disputes[dp.id]), 'lost');
      assert.equal(await result('charge.dispute.closed', s.disputes[dp.id]), 'already');
      const w = await written(f, payment.id);
      assert.deepEqual([w.p.status, w.p.dispute_fee_cents, w.p.dispute_fee_payer, w.balance],
        ['dispute_lost', 1500, payer, payer === 'stylist' ? -220 - 1500 : -220]);
    } finally { await cleanup(key); }
  }
});

test("switched off, what was already paid is still finished, and a payment nobody here made is nobody's", { skip }, async () => {
  const f = await setup('hook8');
  const s = stripe();
  try {
    const a = await visit(f);
    s.loseAnswer = (c) => c.path === '/payment_intents';
    const { body: { payment } } = await pay(f, a);
    delete process.env.TICKET_CHECKOUT;
    assert.equal(await result('payment_intent.succeeded', only(s.intents)), 'settled');
    assert.equal((await written(f, payment.id)).balance, 6780);
    assert.equal(await result('payment_intent.succeeded', { id: 'pi_zz_tp_stranger', object: 'payment_intent', status: 'succeeded', metadata: {} }), 'ignored');
    assert.equal(await result('charge.refunded', { id: 'ch_zz_tp_stranger', object: 'charge', amount_refunded: 5, payment_intent: 'pi_zz_tp_stranger' }), 'ignored');
  } finally { process.env.TICKET_CHECKOUT = 'on'; await cleanup('hook8'); }
});
