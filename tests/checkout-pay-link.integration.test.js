/**
 * Item 3, part 2: when the client's bank wants them to confirm a saved-card
 * payment (3-D Secure), the desk sends a link and the client approves on
 * their own phone (pay-link.js). The tap is their consent: the words, the
 * amount and the time are kept on the payment, as a signature's are.
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';

import guestPage from '../api/appointment.js';
import { call, cleanup, mailbox, noStripe, quietEnv, setup, stripe, visit } from './ticket-fixtures.js';

const skip = process.env.DATABASE_URL ? false : 'DATABASE_URL is not set';
let restore;
let wasTenant;
before(() => { restore = quietEnv(); wasTenant = process.env.DEFAULT_TENANT; process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_zz'; });
after(() => {
  restore(); noStripe();
  if (wasTenant === undefined) delete process.env.DEFAULT_TENANT; else process.env.DEFAULT_TENANT = wasTenant;
  delete process.env.STRIPE_PUBLISHABLE_KEY;
});

const look = (f, who, a) => call(f.cookie[who], 'GET', `checkout?ref=${a.ref}`);
const post = (f, who, a, body) => call(f.cookie[who], 'POST', 'checkout', { ref: a.ref, ...body });
const send = (o = {}) => ({ action: 'link', card: 'client', last4: '4242', tipCents: 2000, totalCents: 12000, authorized: true, ...o });
const charges = (s) => s.calls.filter((c) => c.method === 'POST' && c.path === '/payment_intents');
const rows = async (f, a) => (await f.db.query('SELECT * FROM visit_payments WHERE appointment_id = $1::uuid ORDER BY created_at', [a.id])).rows;

/** The guest's own page, with the booking's link (ref and token) and the pay link. */
function guest(f, a, method, approve, body) {
  process.env.DEFAULT_TENANT = f.t.slug;
  return new Promise((resolve) => {
    const res = {
      code: 200, status(c) { this.code = c; return this; }, setHeader() { return this; },
      end(x) { resolve({ status: this.code, body: x ? JSON.parse(x) : null }); },
    };
    guestPage({
      method, url: `/api/appointment?ref=${a.ref}&t=${a.manage_token}&approve=${approve}`,
      headers: { host: 'localhost' }, body: body ? { approve, ...body } : undefined,
    }, res);
  });
}

test('the desk sends the link: to the client, never shown to the desk, and nothing charged', { skip }, async () => {
  const f = await setup('pl1');
  const s = stripe();
  const box = mailbox();
  try {
    const a = await visit(f);
    const r = await post(f, 'nina', a, send());
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const { link } = r.body;
    assert.ok(link.id && link.expiresAt);
    assert.equal(link.sentTo, 'email');
    assert.ok(!JSON.stringify(r.body).includes(a.manage_token), 'the desk never holds the working link');
    const at = new Date(link.expiresAt) - Date.now();
    assert.ok(at > 29 * 60000 && at <= 30 * 60000 + 5000, 'thirty minutes');
    assert.equal(box.mails.length, 1);
    assert.equal(box.mails[0].to, f.contact.email);
    assert.ok(box.mails[0].html.includes(`approve=${link.id}`) && box.mails[0].html.includes(a.manage_token));
    assert.equal(charges(s).length, 0);
    assert.equal((await rows(f, a)).length, 0, 'no payment until the client approves');
    assert.deepEqual((await look(f, 'nina', a)).body.link, { id: link.id, expiresAt: link.expiresAt, sentTo: 'email', totalCents: 12000 });
    // A second link replaces the first.
    const again = (await post(f, 'nina', a, send())).body.link;
    assert.equal((await guest(f, a, 'GET', link.id)).body.approve.state, 'cancelled');
    assert.equal((await guest(f, a, 'GET', again.id)).body.approve.state, 'open');
    // Cancel.
    assert.equal((await post(f, 'nina', a, { action: 'link-cancel', link: again.id })).status, 200);
    assert.equal((await look(f, 'nina', a)).body.link, null);
    assert.equal((await guest(f, a, 'GET', again.id)).body.approve.state, 'cancelled');
  } finally { box.restore(); await cleanup('pl1'); }
});

test('a link is refused for the same reasons a card payment is', { skip }, async () => {
  const f = await setup('pl2');
  const s = stripe();
  const box = mailbox();
  try {
    const a = await visit(f);
    for (const [bad, status, code] of [
      [{ authorized: undefined }, 400, 'NOT_AUTHORIZED'], [{ totalCents: 11999 }, 409, 'TOTAL_CHANGED'],
      [{ last4: '1111' }, 409, 'CARD_CHANGED'], [{ card: 'visit' }, 409, 'NO_CARD'],
    ]) {
      const r = await post(f, 'nina', a, send(bad));
      assert.deepEqual([r.status, r.body.code], [status, code], JSON.stringify(bad));
    }
    delete process.env.SAVED_CARD_CHECKOUT;
    assert.equal((await post(f, 'nina', a, send())).body.code, 'SAVED_CARD_OFF');
    process.env.SAVED_CARD_CHECKOUT = 'on';
    // Nowhere to send it: a phone that never agreed to texts.
    await f.db.query("UPDATE contacts SET email = '', card_email = NULL, card_phone = NULL WHERE id = $1::uuid", [f.contact.id]);
    await f.db.query("UPDATE appointments SET channel = 'staff', guest_email = '', guest_phone = '8135550177' WHERE id = $1::uuid", [a.id]);
    const none = await post(f, 'nina', a, send());
    assert.deepEqual([none.status, none.body.code], [409, 'NO_WAY_TO_REACH']);
    assert.equal(box.mails.length, 0);
    assert.equal(charges(s).length, 0);
  } finally { process.env.SAVED_CARD_CHECKOUT = 'on'; box.restore(); await cleanup('pl2'); }
});

test('what the client sees, and only with the booking\'s own link', { skip }, async () => {
  const f = await setup('pl3');
  stripe();
  const box = mailbox();
  try {
    const a = await visit(f);
    const { link } = (await post(f, 'nina', a, send())).body;
    const g = await guest(f, a, 'GET', link.id);
    assert.equal(g.status, 200, JSON.stringify(g.body));
    assert.deepEqual({ ...g.body.approve, expiresAt: null }, {
      id: link.id, state: 'open', salon: 'ZZ TP Salon', totalCents: 12000, brand: 'visa', last4: '4242', expiresAt: null,
      words: 'I agree to pay $120.00 to ZZ TP Salon today with my Visa ending 4242 for this visit.',
    });
    // Another visit's link, or a wrong token, shows nothing.
    const b = await visit(f);
    assert.equal((await guest(f, b, 'GET', link.id)).status, 404);
    assert.equal((await guest(f, { ...a, manage_token: 'nope' }, 'GET', link.id)).status, 404);
    // Run out.
    await f.db.query("UPDATE pay_links SET expires_at = now() - interval '1 minute' WHERE id = $1::uuid", [link.id]);
    assert.equal((await guest(f, a, 'GET', link.id)).body.approve.state, 'expired');
    const late = await guest(f, a, 'POST', link.id, { action: 'approve-pay' });
    assert.deepEqual([late.status, late.body.code], [410, 'LINK_EXPIRED']);
  } finally { box.restore(); await cleanup('pl3'); }
});

test('approved with no bank check: paid once, and the tap kept as the client\'s consent', { skip }, async () => {
  const f = await setup('pl4');
  const s = stripe();
  const box = mailbox();
  try {
    const a = await visit(f);
    const { link } = (await post(f, 'nina', a, send())).body;
    const r = await guest(f, a, 'POST', link.id, { action: 'approve-pay' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.state, 'paid');
    const again = await guest(f, a, 'POST', link.id, { action: 'approve-pay' });
    assert.equal(again.body.state, 'paid');
    assert.equal(charges(s).length, 1, 'a second tap charges nothing');
    const [c] = charges(s);
    assert.deepEqual([c.params.amount, c.params.customer, c.params.error_on_requires_action], [12000, 'cus_zz_tp', undefined]);
    const [p] = await rows(f, a);
    assert.equal(p.status, 'paid');
    assert.equal(p.consent_via, 'link');
    assert.equal(p.consent_text, 'I agree to pay $120.00 to ZZ TP Salon today with my Visa ending 4242 for this visit.');
    assert.deepEqual([p.consent_cents, p.consent_signature, p.authorized_by], [12000, null, f.users.nina.id]);
    assert.ok(p.consent_at);
    assert.equal((await guest(f, a, 'GET', link.id)).body.approve.state, 'paid');
    assert.equal((await look(f, 'nina', a)).body.link, null);
  } finally { box.restore(); await cleanup('pl4'); }
});

test('the bank asks: the client confirms on their phone, and the payment waits for it', { skip }, async () => {
  const f = await setup('pl5');
  const s = stripe({ ask3ds: true });
  const box = mailbox();
  try {
    const a = await visit(f);
    const { link } = (await post(f, 'nina', a, send())).body;
    const r = await guest(f, a, 'POST', link.id, { action: 'approve-pay' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.state, 'confirm');
    assert.ok(r.body.clientSecret.startsWith('pi_zz_tp_'));
    assert.equal(r.body.publishableKey, 'pk_test_zz');
    let [p] = await rows(f, a);
    assert.equal(p.status, 'charging');
    // The desk looks meanwhile: the payment is not given up on while the client is confirming.
    await post(f, 'nina', a, { action: 'check' });
    [p] = await rows(f, a);
    assert.equal(p.status, 'charging');
    assert.ok(!s.calls.some((c) => /\/cancel$/.test(c.path)));
    // The bank says yes.
    s.finish3ds(p.payment_intent_id);
    const done = await guest(f, a, 'POST', link.id, { action: 'approve-check' });
    assert.equal(done.body.state, 'paid', JSON.stringify(done.body));
    [p] = await rows(f, a);
    assert.equal(p.status, 'paid');
  } finally { box.restore(); await cleanup('pl5'); }
});

test('a refused card on the link is said to the client, and a visit paid another way cannot be paid again', { skip }, async () => {
  const f = await setup('pl6');
  const s = stripe({ refuse: { message: 'Your card was declined.' } });
  const box = mailbox();
  try {
    const a = await visit(f);
    const { link } = (await post(f, 'nina', a, send())).body;
    const r = await guest(f, a, 'POST', link.id, { action: 'approve-pay' });
    assert.deepEqual([r.body.state, r.body.message], ['failed', 'Your card was declined.']);
    assert.equal((await rows(f, a))[0].consent_via, 'link');
    const b = await visit(f);
    const l2 = (await post(f, 'nina', b, send())).body.link;
    await post(f, 'nina', b, { action: 'pay', requestId: crypto.randomUUID(), method: 'cash', keptBy: 'salon', tipCents: 0, totalCents: 10000 });
    const paid = await guest(f, b, 'POST', l2.id, { action: 'approve-pay' });
    assert.deepEqual([paid.status, paid.body.code], [409, 'PAID']);
    assert.equal(charges(s).length, 1);
  } finally { box.restore(); await cleanup('pl6'); }
});
