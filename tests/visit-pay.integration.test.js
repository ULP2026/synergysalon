/**
 * Taking payment on a ticket (visit-pay.js, /api/staff/checkout), through the
 * real staff router with a stand-in Stripe. What these hold to: the client
 * authorises a total and a card by name, the server works the total out
 * itself, a payment is made once whatever is lost or pressed twice, and a
 * paid visit stays as it was until it is refunded.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';

import guestPage from '../api/appointment.js';
import { karenReply } from '../api/_lib/karen-sms.js';
import { CUS, PM, arrange, call, cleanup, day, noStripe, quietEnv, renter, setup, signed, stripe, visit, written } from './ticket-fixtures.js';

const skip = process.env.DATABASE_URL ? false : 'DATABASE_URL is not set';
let restore;
before(() => { restore = quietEnv(); });
after(() => { restore(); noStripe(); });

const look = (f, who, a) => call(f.cookie[who], 'GET', `checkout?ref=${a.ref}`);
const post = (f, who, a, body) => call(f.cookie[who], 'POST', 'checkout', { ref: a.ref, ...body });
const card = (o = {}) => ({
  action: 'pay', requestId: randomUUID(), method: 'card', card: 'client', last4: '4242', tipCents: 2000, totalCents: 12000, authorized: true, consent: signed(o.totalCents ?? 12000), ...o,
});
const cash = (o = {}) => ({ action: 'pay', requestId: randomUUID(), method: 'cash', keptBy: 'salon', tipCents: 0, totalCents: 10000, ...o });
const charges = (s) => s.calls.filter((c) => c.method === 'POST' && c.path === '/payment_intents');
const payments = async (f, a) => (await f.db.query('SELECT * FROM visit_payments WHERE appointment_id = $1::uuid ORDER BY created_at', [a.id])).rows;

test('what checkout shows: the lines, the total, the tips to offer and the card', { skip }, async () => {
  const f = await setup('pay1');
  stripe();
  try {
    const a = await visit(f, 'nina', [6000, 4500]);
    const { status, body } = await look(f, 'nina', a);
    assert.equal(status, 200);
    assert.deepEqual({ ...body, startsAt: null }, {
      on: true,
      ref: a.ref,
      visitStatus: 'booked',
      startsAt: null,
      client: 'ZZ TP Client',
      salon: 'ZZ TP Salon',
      email: `zz-tp-pay1-client@example.com`,
      stylist: 'ZZ TP nina',
      lines: [{ name: 'ZZ cut', priceCents: 6000, perHour: false }, { name: 'ZZ color', priceCents: 4500, perHour: false }],
      serviceCents: 10500,
      tipChoices: [{ pct: 15, cents: 1575 }, { pct: 20, cents: 2100 }, { pct: 25, cents: 2625 }],
      cards: [{ card: 'client', brand: 'visa', last4: '4242' }],
      canPay: true,
      why: null,
      methods: { card: { ok: true, why: null }, cash: { ok: true, why: null }, outside_card: { ok: true, why: null } },
      payment: null,
      payments: [],
      canRefund: false,
      canEditTicket: true,
      link: null,
    });
    assert.equal((await look(f, 'owner', a)).body.canRefund, true);
    assert.equal((await look(f, 'rosa', a)).status, 404, 'somebody else\'s visit');
    // The visit's own card is offered before the one on the client's record.
    const b = await visit(f, 'nina', 10000, { card: true });
    assert.deepEqual((await look(f, 'nina', b)).body.cards.map((c) => [c.card, c.last4]), [['visit', '5454'], ['client', '4242']]);
  } finally { await cleanup('pay1'); }
});

test('why a visit cannot be paid for, said the same by the screen and by the press', { skip }, async () => {
  const f = await setup('pay2');
  const s = stripe();
  try {
    const why = async (a, code, body = cash({ totalCents: 10000 })) => {
      const l = (await look(f, 'owner', a)).body;
      assert.deepEqual([l.canPay, l.why?.code], [false, code]);
      assert.ok(l.why.message.length > 10);
      const p = await post(f, 'owner', a, body);
      assert.deepEqual([p.status, p.body.code], [409, code], JSON.stringify(p.body));
      assert.equal((await payments(f, a)).length, 0);
    };
    await why(await visit(f, 'nina', [6000, null]), 'NOT_PRICED');
    await why(await visit(f, 'nina', 10000, { status: 'cancelled' }), 'VISIT_STATUS');
    await why(await visit(f, 'nina', 10000, { status: 'no_show' }), 'VISIT_STATUS');
    await why(await visit(f, 'nina', 10000, { at: `${day(2)}T10:00:00-05:00` }), 'TOO_EARLY');
    await why(await visit(f, 'rosa'), 'NO_PAY');
    const held = await visit(f, 'nina');
    await f.db.query("UPDATE appointments SET hold_until = now() + interval '1 hour' WHERE id = $1::uuid", [held.id]);
    await why(held, 'AWAITING_CARD');
    const gone = await visit(f, 'rosa');
    await arrange(f, 'rosa', renter(0));
    await f.db.query("UPDATE staff_users SET status = 'disabled' WHERE id = $1::uuid", [f.users.rosa.id]);
    await why(gone, 'NO_LOGIN');
    assert.equal(s.calls.length, 0);

    // A card only: none saved, or charges off. Cash still works.
    await f.db.query('UPDATE contacts SET card_pm_id = NULL WHERE id = $1::uuid', [f.contact.id]);
    const a = await visit(f);
    const l = (await look(f, 'nina', a)).body;
    assert.deepEqual([l.canPay, l.methods.card.ok, l.methods.card.why.code, l.methods.cash.ok], [true, false, 'NO_CARD', true]);
    assert.equal((await post(f, 'nina', a, card())).body.code, 'NO_CARD');
    noStripe();
    assert.equal((await look(f, 'nina', a)).body.methods.card.why.code, 'CHARGES_OFF');
    assert.equal((await post(f, 'nina', a, card())).body.code, 'CHARGES_OFF');
  } finally { await cleanup('pay2'); }
});

test('switched off, checkout says so and takes nothing', { skip }, async () => {
  const f = await setup('pay3');
  const s = stripe();
  delete process.env.TICKET_CHECKOUT;
  try {
    const a = await visit(f);
    assert.deepEqual((await look(f, 'nina', a)).body, { on: false });
    for (const body of [card(), cash(), { action: 'check' }]) {
      const r = await post(f, 'nina', a, body);
      assert.deepEqual([r.status, r.body.code], [409, 'CHECKOUT_OFF']);
    }
    assert.equal(s.calls.length, 0);
  } finally { process.env.TICKET_CHECKOUT = 'on'; await cleanup('pay3'); }
});

test('a card on file: the total and last 4 authorised, charged once, the balance written', { skip }, async () => {
  const f = await setup('pay4');
  const s = stripe();
  try {
    const a = await visit(f);
    for (const [bad, status, code] of [
      [{ authorized: undefined }, 400, 'NOT_AUTHORIZED'], [{ last4: '1111' }, 409, 'CARD_CHANGED'], [{ last4: undefined }, 409, 'CARD_CHANGED'],
      [{ card: 'visit' }, 409, 'NO_CARD'], [{ totalCents: 11999 }, 409, 'TOTAL_CHANGED'], [{ tipCents: -1 }, 400], [{ tipCents: 1.5 }, 400],
      [{ requestId: 'x' }, 400], [{ method: 'gold' }, 400],
    ]) {
      const r = await post(f, 'nina', a, card(bad));
      assert.equal(r.status, status, JSON.stringify([bad, r.body]));
      if (code) assert.equal(r.body.code, code);
    }
    const stale = await post(f, 'nina', a, card({ totalCents: 11999 }));
    assert.deepEqual([stale.body.serviceCents, stale.body.totalCents], [10000, 12000], 'what it comes to now');
    assert.equal(charges(s).length, 0);

    const press = card();
    const r = await post(f, 'nina', a, press);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.ok, true);
    const { id, at, consent, ...shown } = r.body.payment;
    assert.ok(id && at);
    assert.deepEqual(shown, {
      method: 'card', keptBy: null, status: 'paid', card: { brand: 'visa', last4: '4242' }, serviceCents: 10000, tipCents: 2000,
      totalCents: 12000, refundedCents: 0, error: null, by: 'ZZ TP nina', receiptSentAt: null,
    });
    assert.deepEqual([consent.via, consent.text], ['signature', 'I agree to pay $120.00 to ZZ TP Salon today with my Visa ending 4242 for this visit.']);
    const [c] = charges(s);
    assert.deepEqual([c.params.amount, c.params.customer, c.params.payment_method, c.params.confirm, c.params.off_session, c.params.error_on_requires_action],
      [12000, CUS, PM, true, undefined, true]);
    assert.deepEqual(c.params.metadata, { payment: id, booking: a.id, stylist: f.chairs.nina.id, tenant: f.t.id });
    assert.equal((await written(f, id)).balance, 6780);

    // The same press again (a dropped reply, a double tap) is the same payment.
    const again = await post(f, 'nina', a, press);
    assert.deepEqual([again.status, again.body.payment.id], [200, id]);
    const other = await post(f, 'nina', a, card());
    assert.deepEqual([other.status, other.body.code], [409, 'PAID']);
    assert.equal(charges(s).length, 1);
    assert.equal((await look(f, 'nina', a)).body.payment.id, id);
    // Stripe's id and the card's own never leave the server.
    assert.ok(!/pi_zz|ch_zz|pm_zz|cus_zz/.test(JSON.stringify([r.body, (await look(f, 'owner', a)).body])));
  } finally { await cleanup('pay4'); }
});

test('two presses at once charge once', { skip }, async () => {
  const f = await setup('pay5');
  const s = stripe();
  try {
    const a = await visit(f);
    const out = await Promise.all([post(f, 'nina', a, card()), post(f, 'owner', a, card()), post(f, 'nina', a, cash({ totalCents: 10000 }))]);
    assert.equal(out.filter((r) => r.status === 200 && r.body.ok).length, 1);
    assert.equal((await payments(f, a)).filter((p) => p.status === 'paid').length, 1);
    assert.ok(charges(s).length <= 1);
  } finally { await cleanup('pay5'); }
});

test('a refused card is said, kept, and the visit can be paid another way', { skip }, async () => {
  const f = await setup('pay6');
  const s = stripe({ refuse: { message: 'Your card has insufficient funds.' } });
  try {
    const a = await visit(f);
    const r = await post(f, 'nina', a, card());
    assert.deepEqual([r.status, r.body.ok, r.body.payment.status, r.body.payment.error], [200, false, 'failed', 'Your card has insufficient funds.']);
    s.refuse = { code: 'authentication_required', message: 'Needs authentication' };
    const b = await post(f, 'nina', a, card());
    assert.equal(b.body.payment.status, 'requires_action');
    assert.match(b.body.payment.error, /bank/i);
    assert.ok(s.calls.some((c) => /\/cancel$/.test(c.path)), 'and it can never be approved later');
    const c = await post(f, 'nina', a, cash({ tipCents: 500, totalCents: 10500 }));
    assert.equal(c.body.ok, true);
    assert.equal((await written(f, c.body.payment.id)).balance, 5500);
    const l = (await look(f, 'nina', a)).body;
    assert.deepEqual([l.payment.method, l.payments.map((p) => p.status)], ['cash', ['paid', 'requires_action', 'failed']]);
  } finally { await cleanup('pay6'); }
});

test("a lost answer is never charged again: Stripe is asked what became of it", { skip }, async () => {
  const f = await setup('pay7');
  const s = stripe();
  try {
    const a = await visit(f);
    s.loseAnswer = (c) => c.path === '/payment_intents';
    const press = card();
    const r = await post(f, 'nina', a, press);
    assert.deepEqual([r.status, r.body.ok, r.body.payment.status], [200, false, 'charging']);
    assert.equal((await post(f, 'nina', a, cash())).body.code, 'CHARGING', 'nothing else while it is unknown');
    const c = await post(f, 'nina', a, { action: 'check' });
    assert.deepEqual([c.status, c.body.ok, c.body.payment.status], [200, true, 'paid']);
    assert.equal(charges(s).length, 1);
    assert.equal((await written(f, c.body.payment.id)).balance, 6780);

    // Never reached Stripe: still unknown at first, and after ten minutes it never happened.
    const b = await visit(f);
    s.dropBefore = (x) => x.method === 'POST' && x.path === '/payment_intents';
    await post(f, 'nina', b, card());
    assert.equal((await post(f, 'nina', b, { action: 'check' })).body.payment.status, 'charging');
    await f.db.query("UPDATE visit_payments SET authorized_at = now() - interval '11 minutes' WHERE appointment_id = $1::uuid", [b.id]);
    const late = await look(f, 'nina', b);
    assert.deepEqual([late.body.payment, late.body.payments[0].status], [null, 'failed']);
    assert.match(late.body.payments[0].error, /never reached/i);
    assert.equal(charges(s).length, 2, 'and looking did not charge it');
    assert.equal((await post(f, 'nina', b, cash())).body.ok, true);
  } finally { await cleanup('pay7'); }
});

test('cash and an outside card say who kept the money', { skip }, async () => {
  const f = await setup('pay8');
  stripe();
  try {
    const a = await visit(f);
    assert.equal((await post(f, 'nina', a, cash({ keptBy: undefined }))).status, 400);
    const r = await post(f, 'nina', a, { ...cash(), method: 'outside_card', keptBy: 'stylist' });
    assert.deepEqual([r.body.payment.method, r.body.payment.keptBy, r.body.payment.status], ['outside_card', 'stylist', 'paid']);
    assert.equal((await written(f, r.body.payment.id)).balance, -5000);
    const zero = await visit(f, 'nina', 0);
    assert.equal((await post(f, 'nina', zero, cash({ totalCents: 0 }))).body.code, 'NOTHING_TO_PAY');
    assert.equal((await post(f, 'nina', zero, cash({ tipCents: 1000, totalCents: 1000 }))).body.ok, true);
  } finally { await cleanup('pay8'); }
});

test('a paid visit is not cancelled, missed, deleted, repriced or moved to another chair', { skip }, async () => {
  const f = await setup('pay9');
  stripe();
  try {
    const a = await visit(f);
    await post(f, 'nina', a, cash());
    const act = (action, extra) => call(f.cookie.owner, 'POST', 'appointment', { ref: a.ref, action, ...extra });
    for (const [action, extra] of [['cancel'], ['no_show'], ['delete'], ['price', { prices: [5000] }], ['services', { services: ['zz-tp-color'] }]]) {
      const r = await act(action, extra);
      assert.equal(r.status, 409, `${action} ${JSON.stringify(r.body)}`);
      assert.equal(r.body.code, 'PAID_VISIT', action);
      assert.match(r.body.error, /refund/i);
    }
    assert.equal((await act('complete')).status, 200);
    const ticket = (await call(f.cookie.owner, 'GET', `appointment?ref=${a.ref}`)).body;
    assert.equal(ticket.status, 'completed');
    assert.deepEqual(ticket.transactions.map((t) => [t.method, t.status, t.totalCents]), [['cash', 'paid', 10000]]);
  } finally { await cleanup('pay9'); }
});

test('refunds: the owner only, part then all, the figure checked, and lost answers never refunded twice', { skip }, async () => {
  const f = await setup('pay10');
  const s = stripe();
  try {
    const a = await visit(f);
    const id = (await post(f, 'nina', a, card())).body.payment.id;
    const refund = (who, amountCents, shown) => post(f, who, a, { action: 'refund', payment: id, amountCents, expectedRefundedCents: shown });
    for (const who of ['nina', 'manager']) assert.ok([403, 404].includes((await refund(who, 100, 0)).status), who);
    assert.equal((await refund('owner', 0, 0)).status, 400);
    assert.equal((await refund('owner', 12001, 0)).status, 400);
    assert.equal((await refund('owner', 100, 50)).body.code, 'REFUND_CHANGED');
    const part = await refund('owner', 6000, 0);
    assert.deepEqual([part.status, part.body.payment.status, part.body.payment.refundedCents], [200, 'paid', 6000]);
    assert.equal((await written(f, id)).balance, 2000 - 220 + 2000);
    assert.equal((await refund('owner', 6000, 0)).body.code, 'REFUND_CHANGED', 'a second press of the same refund');
    s.refuseRefund = 'Insufficient balance';
    assert.equal((await refund('owner', 1000, 6000)).body.code, 'REFUND_REFUSED');

    s.loseAnswer = (c) => c.path === '/refunds';
    assert.equal((await refund('owner', 6000, 6000)).status, 502);
    const again = await refund('owner', 6000, 6000);
    assert.equal(again.body.code, 'REFUND_DONE');
    assert.equal(s.refunds.length, 2);
    const w = await written(f, id);
    assert.deepEqual([w.p.status, w.p.refunded_cents, w.balance], ['refunded', 12000, -220]);

    // Refunded, the visit is free again: it can be changed, and paid for once more. But its money stays on record.
    const l = (await look(f, 'owner', a)).body;
    assert.deepEqual([l.canPay, l.payment], [true, null]);
    const del = await call(f.cookie.owner, 'POST', 'appointment', { ref: a.ref, action: 'delete' });
    assert.deepEqual([del.status, del.body.code], [409, 'HAS_PAYMENT']);
    assert.equal((await call(f.cookie.owner, 'POST', 'appointment', { ref: a.ref, action: 'cancel' })).status, 200);
  } finally { await cleanup('pay10'); }
});

test('cash given back is recorded without Stripe', { skip }, async () => {
  const f = await setup('pay11');
  const s = stripe();
  try {
    const a = await visit(f);
    const id = (await post(f, 'nina', a, cash({ tipCents: 1000, totalCents: 11000 }))).body.payment.id;
    const r = await post(f, 'owner', a, { action: 'refund', payment: id, amountCents: 11000, expectedRefundedCents: 0 });
    assert.equal(r.body.payment.status, 'refunded');
    assert.equal((await written(f, id)).balance, 0);
    assert.equal(s.calls.length, 0);
  } finally { await cleanup('pay11'); }
});

test('a visit only ever refused a card can still be deleted', { skip }, async () => {
  const f = await setup('pay12');
  stripe({ refuse: {} });
  try {
    const a = await visit(f);
    await post(f, 'nina', a, card());
    assert.equal((await call(f.cookie.owner, 'POST', 'appointment', { ref: a.ref, action: 'delete' })).status, 200);
  } finally { await cleanup('pay12'); }
});

test("the client's Activity says what was paid and refunded, and by whom", { skip }, async () => {
  const f = await setup('pay13');
  stripe();
  try {
    const a = await visit(f);
    const id = (await post(f, 'nina', a, card())).body.payment.id;
    await post(f, 'owner', a, { action: 'refund', payment: id, amountCents: 500, expectedRefundedCents: 0 });
    const { rows } = await f.db.query('SELECT field, who_name, new_value FROM contact_changes WHERE contact_id = $1::uuid ORDER BY id', [f.contact.id]);
    assert.deepEqual(rows.map((r) => [r.field, r.who_name, r.new_value]).sort(), [
      ['visit_paid', 'ZZ TP nina', '$120.00 by card ending 4242'], ['visit_refunded', 'ZZ TP owner', '$5.00 of $120.00']]);
  } finally { await cleanup('pay13'); }
});

test('a paid visit is not called off by the guest or by text either, and both are told why', { skip }, async () => {
  const f = await setup('pay14');
  stripe();
  const was = process.env.DEFAULT_TENANT;
  try {
    const a = await visit(f, 'nina', 10000, { at: new Date(Date.now() + 5 * 3600000).toISOString() });
    await f.db.query(
      `INSERT INTO visit_payments (tenant_id, appointment_id, stylist_id, request_id, method, kept_by, status, service_cents, tip_cents, arrangement)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'cash', 'salon', 'paid', 10000, 0, '{"payType":"commission","stylistPct":50}')`,
      [f.t.id, a.id, f.chairs.nina.id, randomUUID()]);
    process.env.DEFAULT_TENANT = f.t.slug;
    const guest = await new Promise((resolve) => {
      const res = { code: 200, status(c) { this.code = c; return this; }, setHeader() { return this; }, end(x) { resolve({ status: this.code, body: JSON.parse(x) }); } };
      guestPage({ method: 'DELETE', url: `/api/appointment?ref=${a.ref}&t=${a.manage_token}`, headers: { host: 'localhost' } }, res);
    });
    assert.deepEqual([guest.status, guest.body.code], [409, 'PAID_VISIT'], JSON.stringify(guest.body));

    const phone = '+18135550177';
    await karenReply(f.t, phone, 'I need to cancel', undefined, { ai: null });
    const said = await karenReply(f.t, phone, 'yes', undefined, { ai: null });
    assert.match(said, /paid for/i);
    assert.equal((await f.db.query('SELECT status FROM appointments WHERE id = $1::uuid', [a.id])).rows[0].status, 'booked');
  } finally {
    if (was === undefined) delete process.env.DEFAULT_TENANT; else process.env.DEFAULT_TENANT = was;
    await cleanup('pay14');
  }
});

test('a stylist sets the prices on their own ticket before checkout, logged as theirs; never on another chair', { skip }, async () => {
  const f = await setup('pay15');
  stripe();
  const price = (who, a, prices) => call(f.cookie[who], 'POST', 'appointment', { ref: a.ref, action: 'price', prices });
  try {
    const a = await visit(f, 'nina', [6000, null]);
    assert.equal((await look(f, 'nina', a)).body.canEditTicket, true);
    const r = await price('nina', a, [6000, 4500]);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await look(f, 'nina', a)).body.serviceCents, 10500);
    assert.equal((await price('rosa', a, [1, 1])).status, 404);
    assert.equal((await price('desk', a, [1, 1])).status, 404);
    const { rows } = await f.db.query("SELECT who_name, new_value FROM contact_changes WHERE contact_id = $1::uuid AND field = 'visit_price'", [f.contact.id]);
    assert.deepEqual(rows, [{ who_name: 'ZZ TP nina', new_value: 'ZZ cut $60, ZZ color $45' }]);
    delete process.env.TICKET_CHECKOUT;
    assert.equal((await price('nina', a, [1, 1])).status, 403, 'as it was with the switch off');
    assert.equal((await price('owner', a, [7000, 4500])).status, 200);
  } finally { process.env.TICKET_CHECKOUT = 'on'; await cleanup('pay15'); }
});

test('cash for several visits of one stylist at the same moment is all recorded', { skip }, async () => {
  const f = await setup('paylock');
  stripe();
  try {
    const visits = [];
    for (let i = 0; i < 8; i += 1) visits.push(await visit(f, 'nina'));
    const out = await Promise.all(visits.map((a) => post(f, 'owner', a, cash())));
    assert.deepEqual(out.map((r) => r.status), visits.map(() => 200), JSON.stringify(out.map((r) => r.body.error)));
    const { rows: [b] } = await f.db.query('SELECT sum(amount_cents)::int AS cents FROM balance_entries WHERE tenant_id = $1::uuid', [f.t.id]);
    assert.equal(b.cents, 8 * 5000);
  } finally { await cleanup('paylock'); }
});

test('a client who has paid for a visit still to come is not deleted, and is named', { skip }, async () => {
  const f = await setup('paydel');
  stripe();
  try {
    const a = await visit(f);
    assert.equal((await post(f, 'owner', a, cash())).status, 200);
    await f.db.query("UPDATE appointments SET starts_at = now() + interval '1 hour', during = tstzrange(now() + interval '1 hour', now() + interval '65 minutes', '[)') WHERE id = $1::uuid", [a.id]);
    for (const b of [{ id: f.contact.id }, { ids: [f.contact.id], confirm: 'DELETE' }]) {
      const r = await call(f.cookie.owner, 'DELETE', 'contacts', b);
      assert.deepEqual([r.status, r.body.code], [409, 'PAID_VISIT']);
      assert.match(r.body.error, /^ZZ TP Client has paid for a visit that is still to come/);
    }
    const { rows } = await f.db.query('SELECT 1 FROM contacts WHERE id = $1::uuid', [f.contact.id]);
    assert.equal(rows.length, 1);
  } finally { await cleanup('paydel'); }
});
