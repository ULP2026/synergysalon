/**
 * The receipt emailed once a visit is paid for (Luis, 2026-12-01): the
 * services, the tip, the total and how it was paid, once, and never the
 * reason a payment fails.
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';

import { call, cleanup, hook, mailbox, noStripe, quietEnv, setup, signed, stripe, visit } from './ticket-fixtures.js';

const skip = process.env.DATABASE_URL ? false : 'DATABASE_URL is not set';
let restore;
before(() => { restore = quietEnv(); });
after(() => { noStripe(); restore(); });

// A card payment is signed for the total it sends.
const pay = (f, v, o) => call(f.cookie.nina, 'POST', 'checkout', {
  ref: v.ref, action: 'pay', requestId: crypto.randomUUID(), ...o, ...(o.method === 'card' ? { consent: signed(o.totalCents) } : {}),
});
const CARD = { method: 'card', card: 'client', last4: '4242', authorized: true };
const sends = async (f) => (await f.db.query(
  'SELECT id, kind, to_email, subject, status, error, contact_id FROM message_sends WHERE tenant_id = $1::uuid ORDER BY sent_at', [f.t.id])).rows;

test('services, tip, total and the card, emailed once and kept', { skip }, async () => {
  const f = await setup('rc1');
  const s = stripe();
  const box = mailbox();
  try {
    const v = await visit(f, 'nina', [6000, 4000]);
    const r = await pay(f, v, { ...CARD, tipCents: 2000, totalCents: 12000 });
    assert.equal(r.body.ok, true, JSON.stringify(r.body));
    assert.ok(r.body.payment.receiptSentAt);
    // Stripe's own word arriving after changes nothing.
    await hook('payment_intent.succeeded', [...s.intents.values()][0]);
    assert.equal(box.mails.length, 1);
    const [m] = box.mails;
    assert.deepEqual([m.to, m.subject], [f.contact.email, 'Your receipt from ZZ TP Salon: $120.00']);
    for (const said of ['ZZ cut · $60.00', 'ZZ color · $40.00', '$20.00', '$120.00', 'Visa ending 4242', 'ZZ TP nina']) {
      assert.ok(m.text.includes(said) && m.html.includes(said), said);
    }
    const [row] = await sends(f);
    assert.deepEqual([row.kind, row.status, row.contact_id], ['receipt', 'sent', f.contact.id]);

    // It opens again as it was sent, also after a refund, for the stylist whose client it is.
    const { body: p } = await call(f.cookie.owner, 'GET', `checkout?ref=${v.ref}`);
    assert.equal((await call(f.cookie.owner, 'POST', 'checkout', {
      ref: v.ref, action: 'refund', payment: p.payment.id, amountCents: 12000, expectedRefundedCents: 0,
    })).body.ok, true);
    const open = await call(f.cookie.nina, 'GET', `business?sent=${row.id}`);
    assert.equal(open.status, 200, JSON.stringify(open.body));
    assert.deepEqual([open.body.kind, open.body.subject, open.body.text], ['receipt', m.subject, m.text]);
    assert.equal((await call(f.cookie.rosa, 'GET', `business?sent=${row.id}`)).status, 404);
    const { body } = await call(f.cookie.nina, 'GET', `contacts?id=${f.contact.id}`);
    assert.match(JSON.stringify(body), /"Payment Receipt"/);
  } finally { box.restore(); delete process.env.RESEND_API_KEY; noStripe(); await cleanup('rc1'); }
});

test('cash and a card run outside the app; no tip is no tip line; a price recorded only as a whole is not split', { skip }, async () => {
  const f = await setup('rc2');
  const box = mailbox();
  try {
    await pay(f, await visit(f), { method: 'cash', keptBy: 'salon', tipCents: 0, totalCents: 10000 });
    const v = await visit(f);
    await f.db.query("UPDATE appointments SET services = NULL, notes = 'Services: ZZ cut, ZZ color' WHERE id = $1::uuid", [v.id]);
    const r = await pay(f, v, { method: 'outside_card', keptBy: 'stylist', tipCents: 500, totalCents: 10500 });
    assert.equal(r.body.ok, true, JSON.stringify(r.body));
    const [cash, out] = box.mails.map((m) => m.text);
    assert.match(cash, /Paid with\W+Cash/);
    assert.doesNotMatch(cash, /Tip/);
    assert.match(out, /Paid with\W+Card\s/);
    assert.match(out, /Services total\W+\$100\.00/);
    // Who kept the money, and what the stylist makes of it, are the salon's business.
    for (const t of [cash, out]) assert.doesNotMatch(t, /kept|stylist|share|rent\b|4242/i);
  } finally { box.restore(); delete process.env.RESEND_API_KEY; await cleanup('rc2'); }
});

test('a receipt that cannot go never touches the payment', { skip }, async () => {
  const f = await setup('rc3');
  const box = mailbox();
  try {
    box.refuse = 'zz no';
    let r = await pay(f, await visit(f), { method: 'cash', keptBy: 'salon', tipCents: 0, totalCents: 10000 });
    assert.deepEqual([r.body.ok, r.body.payment.receiptSentAt], [true, null]);
    const [row] = await sends(f);
    assert.deepEqual([row.kind, row.status], ['receipt', 'failed']);
    assert.match(row.error, /zz no/);

    // No address anywhere, then a client with none but one typed for the booking.
    box.refuse = null;
    await f.db.query("UPDATE contacts SET email = '' WHERE id = $1::uuid", [f.contact.id]);
    const v = await visit(f);
    await f.db.query("UPDATE appointments SET guest_email = '', channel = 'staff' WHERE id = $1::uuid", [v.id]);
    r = await pay(f, v, { method: 'cash', keptBy: 'salon', tipCents: 0, totalCents: 10000 });
    assert.deepEqual([r.body.ok, r.body.payment.receiptSentAt, box.mails.length], [true, null, 0]);
    const v2 = await visit(f);
    await f.db.query("UPDATE appointments SET guest_email = 'zz-tp-typed@example.com' WHERE id = $1::uuid", [v2.id]);
    await pay(f, v2, { method: 'cash', keptBy: 'salon', tipCents: 0, totalCents: 10000 });
    assert.deepEqual(box.mails.map((m) => m.to), ['zz-tp-typed@example.com']);

    // Refused at the card: nothing was paid, so nothing is receipted.
    const s = stripe();
    s.refuse = {};
    assert.equal((await pay(f, await visit(f), { ...CARD, tipCents: 0, totalCents: 10000 })).body.ok, false);
    assert.equal(box.mails.length, 1);
  } finally { box.restore(); delete process.env.RESEND_API_KEY; noStripe(); await cleanup('rc3'); }
});
