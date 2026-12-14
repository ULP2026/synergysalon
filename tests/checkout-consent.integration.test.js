/**
 * Item 3 (ClickUp 1k58pwrfa1g): a saved card is charged at Checkout only with
 * the client's own signature, and what they signed is kept on the payment:
 * the words, the amount, the time. Chief's ruling: a desk tick alone is not
 * enough, the card having been saved under the no-show wording. A switch of
 * its own (SAVED_CARD_CHECKOUT) keeps it off until it is turned on.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';

import { savedCardCheckoutOn } from '../api/_lib/visit-money.js';
import { PM, SIGNED, call, cleanup, day, noStripe, quietEnv, setup, signed, stripe, visit } from './ticket-fixtures.js';

const skip = process.env.DATABASE_URL ? false : 'DATABASE_URL is not set';
let restore;
before(() => { restore = quietEnv(); });
after(() => { restore(); noStripe(); });

const look = (f, who, a) => call(f.cookie[who], 'GET', `checkout?ref=${a.ref}`);
const post = (f, who, a, body) => call(f.cookie[who], 'POST', 'checkout', { ref: a.ref, ...body });
// Signed for the total sent, unless a test says what was signed.
const card = (o = {}) => {
  const b = { action: 'pay', requestId: randomUUID(), method: 'card', card: 'client', last4: '4242', tipCents: 2000, totalCents: 12000, authorized: true, ...o };
  return 'consent' in o ? b : { ...b, consent: signed(b.totalCents) };
};
const cash = (o = {}) => ({ action: 'pay', requestId: randomUUID(), method: 'cash', keptBy: 'salon', tipCents: 0, totalCents: 10000, ...o });
const charges = (s) => s.calls.filter((c) => c.method === 'POST' && c.path === '/payment_intents');
const rows = async (f, a) => (await f.db.query('SELECT * FROM visit_payments WHERE appointment_id = $1::uuid ORDER BY created_at', [a.id])).rows;

test('switched off, a saved card cannot be used at checkout; cash still can', { skip }, async () => {
  const f = await setup('cc1');
  const s = stripe();
  delete process.env.SAVED_CARD_CHECKOUT;
  try {
    const a = await visit(f);
    const l = (await look(f, 'nina', a)).body;
    assert.deepEqual([l.canPay, l.methods.card.ok, l.methods.card.why?.code, l.methods.cash.ok], [true, false, 'SAVED_CARD_OFF', true]);
    const r = await post(f, 'nina', a, card());
    assert.deepEqual([r.status, r.body.code], [409, 'SAVED_CARD_OFF']);
    assert.equal(charges(s).length, 0);
    assert.equal((await post(f, 'nina', a, cash())).body.ok, true);
  } finally { process.env.SAVED_CARD_CHECKOUT = 'on'; await cleanup('cc1'); }
});

test('the switch is off unless it says exactly on', () => {
  const was = process.env.SAVED_CARD_CHECKOUT;
  try {
    for (const v of [undefined, '', 'off', 'true', 'ON', '1']) {
      if (v === undefined) delete process.env.SAVED_CARD_CHECKOUT; else process.env.SAVED_CARD_CHECKOUT = v;
      assert.equal(savedCardCheckoutOn(), false, String(v));
    }
    process.env.SAVED_CARD_CHECKOUT = 'on';
    assert.equal(savedCardCheckoutOn(), true);
  } finally { if (was === undefined) delete process.env.SAVED_CARD_CHECKOUT; else process.env.SAVED_CARD_CHECKOUT = was; }
});

test('the amount signed for is the amount charged, tip included', { skip }, async () => {
  const f = await setup('cc6');
  const s = stripe();
  try {
    const a = await visit(f);
    // Signed for a $10 tip: the server builds the words from the total it charges, never from the screen.
    const r = await post(f, 'nina', a, card({ tipCents: 1000, totalCents: 11000 }));
    assert.equal(r.body.ok, true, JSON.stringify(r.body));
    const [p] = await rows(f, a);
    assert.deepEqual([p.consent_cents, p.service_cents + p.tip_cents, charges(s)[0].params.amount], [11000, 11000, 11000]);
    assert.match(p.consent_text, /\$110\.00/);
    // A total that is not what the client was shown is refused before anything is kept or charged.
    const b = await visit(f);
    const stale = await post(f, 'nina', b, card({ tipCents: 2500, totalCents: 12000 }));
    assert.deepEqual([stale.status, stale.body.code], [409, 'TOTAL_CHANGED']);
    assert.equal((await rows(f, b)).length, 0);
  } finally { await cleanup('cc6'); }
});

test('no signature, or something that is not one, charges nothing', { skip }, async () => {
  const f = await setup('cc2');
  const s = stripe();
  try {
    const a = await visit(f);
    const big = `data:image/png;base64,${'A'.repeat(300 * 1024)}`;
    for (const consent of [undefined, null, {}, { signature: '' }, { signature: 'data:image/jpeg;base64,/9j/4AAQ' },
      { signature: 'data:image/png;base64,aGVsbG8=' }, { signature: big }, { signature: 42 }]) {
      const r = await post(f, 'nina', a, card({ consent }));
      assert.deepEqual([r.status, r.body.code], [400, 'NO_CONSENT'], JSON.stringify(consent)?.slice(0, 60));
    }
    assert.equal(charges(s).length, 0);
    assert.equal((await rows(f, a)).length, 0);
  } finally { await cleanup('cc2'); }
});

test('a signature is for the total the client saw: a tip changed after signing needs a new one', { skip }, async () => {
  const f = await setup('cc8');
  const s = stripe();
  try {
    const a = await visit(f);
    // Signed at $100 with no tip, then the desk sends the total with a $20 tip under that same signature.
    const r = await post(f, 'nina', a, card({ tipCents: 2000, totalCents: 12000, consent: signed(10000) }));
    assert.deepEqual([r.status, r.body.code], [409, 'TOTAL_CHANGED']);
    // A signature that names no total, or not as a whole number of cents, is not tied to anything.
    for (const consent of [SIGNED, signed('12000'), signed(120), signed(12000.5), signed(null)]) {
      const bad = await post(f, 'nina', a, card({ consent }));
      assert.ok([400, 409].includes(bad.status) && ['NO_CONSENT', 'TOTAL_CHANGED'].includes(bad.body.code), JSON.stringify(bad.body));
    }
    assert.deepEqual([(await post(f, 'nina', a, card({ consent: SIGNED }))).body.code], ['NO_CONSENT']);
    assert.equal(charges(s).length, 0, 'nothing charged');
    assert.equal((await rows(f, a)).length, 0, 'nothing kept');
    // Signed again for the new total: it goes through, for that amount.
    const ok = await post(f, 'nina', a, card({ tipCents: 2000, totalCents: 12000, consent: signed(12000) }));
    assert.equal(ok.body.ok, true, JSON.stringify(ok.body));
    assert.deepEqual([(await rows(f, a))[0].consent_cents, charges(s)[0].params.amount], [12000, 12000]);
  } finally { await cleanup('cc8'); }
});

test('signed: charged once, and the words, amount, time and signature kept on the payment', { skip }, async () => {
  const f = await setup('cc3');
  const s = stripe();
  try {
    const a = await visit(f);
    const l = (await look(f, 'nina', a)).body;
    assert.equal(l.salon, 'ZZ TP Salon', 'the name the client screen puts in the words');
    const r = await post(f, 'nina', a, card());
    assert.equal(r.body.ok, true, JSON.stringify(r.body));
    assert.equal(charges(s).length, 1);
    const [p] = await rows(f, a);
    assert.equal(p.consent_via, 'signature');
    assert.equal(p.consent_text, 'I agree to pay $120.00 to ZZ TP Salon today with my Visa ending 4242 for this visit.');
    assert.equal(p.consent_signature, SIGNED.signature);
    assert.equal(p.consent_cents, 12000);
    assert.ok(p.consent_at && Math.abs(new Date(p.consent_at) - Date.now()) < 60000);
    assert.deepEqual({ ...r.body.payment.consent, at: null }, {
      via: 'signature', at: null, text: p.consent_text, signature: SIGNED.signature,
    });
    // Cash is not signed for.
    const b = await visit(f);
    await post(f, 'nina', b, cash());
    const [q] = await rows(f, b);
    assert.deepEqual([q.consent_via, q.consent_text, q.consent_signature], [null, null, null]);
    assert.equal((await look(f, 'nina', b)).body.payment.consent, null);
  } finally { await cleanup('cc3'); }
});

test('a declined card keeps what the client signed on the try', { skip }, async () => {
  const f = await setup('cc4');
  stripe({ refuse: { message: 'Your card was declined.' } });
  try {
    const a = await visit(f);
    const r = await post(f, 'nina', a, card());
    assert.deepEqual([r.body.ok, r.body.payment.status], [false, 'failed']);
    const [p] = await rows(f, a);
    assert.deepEqual([p.consent_via, p.consent_cents], ['signature', 12000]);
  } finally { await cleanup('cc4'); }
});

test("the card on the client's next visit is offered when they have none of their own, charged as it was saved", { skip }, async () => {
  const f = await setup('cc5');
  const s = stripe();
  try {
    await f.db.query('UPDATE contacts SET card_pm_id = NULL, card_brand = NULL, card_last4 = NULL WHERE id = $1::uuid', [f.contact.id]);
    const a = await visit(f);
    assert.deepEqual((await look(f, 'nina', a)).body.cards, []);
    // Another stylist's visit with a card is not this chair's to use.
    await visit(f, 'rosa', 10000, { at: `${day(3)}T11:00:00-05:00`, card: true });
    assert.deepEqual((await look(f, 'nina', a)).body.cards, []);
    await visit(f, 'nina', 10000, { at: `${day(5)}T10:00:00-05:00`, card: true });
    const l = (await look(f, 'nina', a)).body;
    assert.deepEqual(l.cards, [{ card: 'upcoming', brand: 'mastercard', last4: '5454' }]);
    const r = await post(f, 'nina', a, card({ card: 'upcoming', last4: '5454' }));
    assert.equal(r.body.ok, true, JSON.stringify(r.body));
    const [c] = charges(s);
    assert.deepEqual([c.params.customer, c.params.payment_method], ['cus_zz_tp_visit', 'pm_zz_tp_visit']);
    assert.match((await rows(f, a))[0].consent_text, /Mastercard ending 5454/);
    // The next visit's card needs the signature like any other.
    const c2 = await visit(f);
    const unsigned = await post(f, 'nina', c2, card({ card: 'upcoming', last4: '5454', consent: undefined }));
    assert.deepEqual([unsigned.status, unsigned.body.code], [400, 'NO_CONSENT']);
    assert.equal(charges(s).length, 1);
    // With a card of their own, theirs is used and the next visit's is not offered.
    await f.db.query('UPDATE contacts SET card_pm_id = $2::text, card_brand = $3::text, card_last4 = $4::text WHERE id = $1::uuid',
      [f.contact.id, PM, 'visa', '4242']);
    const b = await visit(f);
    assert.deepEqual((await look(f, 'nina', b)).body.cards.map((x) => x.card), ['client']);
  } finally { await cleanup('cc5'); }
});
