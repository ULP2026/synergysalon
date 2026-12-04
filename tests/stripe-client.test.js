/**
 * The Stripe calls card-on-file uses, checked against a recording stand-in
 * (never the network), and the webhook signature check.
 */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';

import {
  StripeError, accountLink, cardFeesOn, chargeOffSession, getTransfer, payoutsOn, createAccount, createCustomer, createSetupCheckout,
  createTransfer, getCharge, getCheckoutSession, getEvent, getSetupIntent, refundCharge, reverseTransfer, setStripeTransport, verifyWebhook,
} from '../api/_lib/stripe.js';

async function recording(fn) {
  const calls = [];
  setStripeTransport(async (method, path, params, headers) => {
    calls.push({ method, path, params, headers });
    return { id: 'zz_obj', url: 'https://stripe.test/zz' };
  });
  try { await fn(calls); } finally { setStripeTransport(null); }
}

test('createCustomer posts the contact with a per-contact idempotency key', async () => {
  await recording(async (calls) => {
    await createCustomer({ name: 'ZZ Guest', email: 'zz@example.com', phone: '8135550100', tenantId: 't1', contactId: 'c9' });
    const c = calls[0];
    assert.equal(c.method, 'POST');
    assert.equal(c.path, '/customers');
    assert.equal(c.params.name, 'ZZ Guest');
    assert.equal(c.params.metadata.contact_id, 'c9');
    assert.equal(c.headers['Idempotency-Key'], 'cus-c9');
  });
});

test('createSetupCheckout is a card-only setup session that shows the consent text', async () => {
  await recording(async (calls) => {
    await createSetupCheckout({
      customer: 'cus_zz', successUrl: 'https://x/ok', cancelUrl: 'https://x/no', expiresAt: 1700000000,
      consentText: 'ZZ consent', metadata: { appointment: 'a1' },
    });
    const c = calls[0];
    assert.equal(c.path, '/checkout/sessions');
    assert.equal(c.params.mode, 'setup');
    assert.equal(c.params.currency, 'usd');
    assert.deepEqual(c.params.payment_method_types, ['card']);
    assert.deepEqual(c.params.wallet_options, { link: { display: 'never' } }, 'no bank or Link choice beside the card');
    assert.equal(c.params.custom_text.submit.message, 'ZZ consent');
    assert.equal(c.params.expires_at, 1700000000);
    assert.deepEqual(c.params.setup_intent_data.metadata, { appointment: 'a1' });
    assert.deepEqual(c.params.metadata, { appointment: 'a1' });
  });
});

test('createSetupCheckout carries an idempotency key and caps the consent text at 1200 characters', async () => {
  await recording(async (calls) => {
    const base = { customer: 'cus_zz', successUrl: 'https://x/ok', cancelUrl: 'https://x/no', expiresAt: 1, metadata: {} };
    await createSetupCheckout({ ...base, consentText: 'short', idempotencyKey: 'cs-a1-1' });
    assert.equal(calls[0].headers['Idempotency-Key'], 'cs-a1-1');
    await createSetupCheckout({ ...base, consentText: 'x'.repeat(1200) });
    assert.equal(calls[1].params.custom_text.submit.message.length, 1200, 'exactly the limit is kept whole');
    await createSetupCheckout({ ...base, consentText: `${'x'.repeat(1198)}\u{1F600}\u{1F600}\u{1F600}` });
    const cut = calls[2].params.custom_text.submit.message;
    assert.ok(cut.length <= 1200 && cut.endsWith('…'), 'longer is truncated with an ellipsis, within 1200 either way of counting');
    assert.ok(!/[\ud800-\udbff]$/.test(cut.slice(0, -1)), 'never cut inside a surrogate pair');
  });
});

test('getCheckoutSession expands the saved card', async () => {
  await recording(async (calls) => {
    await getCheckoutSession('cs_zz');
    assert.equal(calls[0].method, 'GET');
    assert.equal(calls[0].path, '/checkout/sessions/cs_zz');
    assert.deepEqual(calls[0].params.expand, ['setup_intent.payment_method']);
  });
});

test('chargeOffSession confirms without the guest and carries the idempotency key', async () => {
  await recording(async (calls) => {
    await chargeOffSession({
      customer: 'cus_zz', paymentMethod: 'pm_zz', amountCents: 2500, group: 'grp1', metadata: { a: 1 }, idempotencyKey: 'fee-zz',
    });
    const c = calls[0];
    assert.equal(c.path, '/payment_intents');
    assert.equal(c.params.amount, 2500);
    assert.equal(c.params.currency, 'usd');
    assert.equal(c.params.confirm, true);
    assert.equal(c.params.off_session, true);
    assert.equal(c.params.payment_method, 'pm_zz');
    assert.equal(c.params.transfer_group, 'grp1');
    assert.equal(c.headers['Idempotency-Key'], 'fee-zz');
  });
});

test('getCharge expands its balance transaction', async () => {
  await recording(async (calls) => {
    await getCharge('ch_zz');
    assert.equal(calls[0].path, '/charges/ch_zz');
    assert.deepEqual(calls[0].params.expand, ['balance_transaction']);
  });
});

test('createTransfer can be tied to its charge with sourceTransaction', async () => {
  await recording(async (calls) => {
    await createTransfer({ amountCents: 100, destination: 'acct_zz', idempotencyKey: 'k', group: 'g', sourceTransaction: 'ch_zz' });
    assert.equal(calls[0].params.source_transaction, 'ch_zz');
    assert.equal(calls[0].headers['Idempotency-Key'], 'k');
  });
});

test('refundCharge and reverseTransfer send their amounts and keys', async () => {
  await recording(async (calls) => {
    await refundCharge({ charge: 'ch_zz', amountCents: 300, idempotencyKey: 'rf1' });
    assert.equal(calls[0].path, '/refunds');
    assert.equal(calls[0].params.charge, 'ch_zz');
    assert.equal(calls[0].params.amount, 300);
    assert.equal(calls[0].headers['Idempotency-Key'], 'rf1');
    await reverseTransfer({ transfer: 'tr_zz', amountCents: 200, idempotencyKey: 'rv1' });
    assert.equal(calls[1].path, '/transfers/tr_zz/reversals');
    assert.equal(calls[1].params.amount, 200);
    assert.equal(calls[1].headers['Idempotency-Key'], 'rv1');
  });
});

test('createAccount asks for the four controller keys and no type', async () => {
  await recording(async (calls) => {
    await createAccount({ email: 'zz@example.com', name: 'ZZ Stylist', staffUserId: 's1', tenantId: 't1' });
    const p = calls[0].params;
    assert.equal(p.type, undefined);
    assert.equal(p.controller.stripe_dashboard.type, 'express');
    assert.equal(p.controller.fees.payer, 'application');
    assert.equal(p.controller.losses.payments, 'application');
    assert.equal(p.controller.requirement_collection, 'stripe');
    assert.equal(p.capabilities.transfers.requested, true);
    assert.equal(calls[0].headers['Idempotency-Key'], 'acct-s1');
  });
});

test('accountLink is onboarding that collects what is eventually due', async () => {
  await recording(async (calls) => {
    await accountLink('acct_zz', { refreshUrl: 'https://x/r', returnUrl: 'https://x/b' });
    assert.equal(calls[0].params.type, 'account_onboarding');
    assert.equal(calls[0].params.collect, 'eventually_due');
  });
});

// ── verifyWebhook ────────────────────────────────────────────────────────
const SECRET = 'whsec_test_zz';
const NOW = 1700000000;
const sign = (t, body, secret = SECRET) => createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
const body = JSON.stringify({ id: 'evt_zz', type: 'checkout.session.completed' });

test('verifyWebhook accepts a signed body, string or Buffer, and any matching v1', () => {
  const good = sign(NOW, body);
  assert.equal(verifyWebhook(body, `t=${NOW},v1=${good}`, SECRET, NOW).id, 'evt_zz');
  assert.equal(verifyWebhook(Buffer.from(body), `t=${NOW},v1=${good}`, SECRET, NOW).id, 'evt_zz');
  assert.equal(verifyWebhook(body, `t=${NOW},v1=${'0'.repeat(64)},v1=${good},v0=ab`, SECRET, NOW + 10).id, 'evt_zz');
});

test('verifyWebhook refuses a changed body, an old signature, a wrong secret, a short v1 and no v1', () => {
  const good = sign(NOW, body);
  const bad = (raw, header, now = NOW) => assert.throws(
    () => verifyWebhook(raw, header, SECRET, now),
    (e) => e instanceof StripeError && e.code === 'bad_signature',
  );
  bad(`${body} `, `t=${NOW},v1=${good}`);
  bad(body, `t=${NOW},v1=${good}`, NOW + 301);
  bad(body, `t=${NOW},v1=${good}`, NOW - 301);
  bad(body, `t=${NOW},v1=${sign(NOW, body, 'whsec_other_zz')}`);
  bad(body, `t=${NOW},v1=abcd`);
  bad(body, `t=${NOW},v0=${good}`);
  bad(body, '');
  bad(body, `v1=${good}`);
  assert.equal(verifyWebhook(body, `t=${NOW},v1=${good}`, SECRET, NOW + 300).id, 'evt_zz', 'exactly at the tolerance is fine');
});

test('verifyWebhook refuses an empty secret, a non-numeric timestamp and a clock that is not a number', () => {
  const good = sign(NOW, body);
  const bad = (fn) => assert.throws(fn, (e) => e instanceof StripeError && e.code === 'bad_signature');
  bad(() => verifyWebhook(body, `t=${NOW},v1=${good}`, '', NOW));
  bad(() => verifyWebhook(body, `t=${NOW},v1=${good}`, undefined, NOW));
  bad(() => verifyWebhook(body, `t=17e8,v1=${sign('17e8', body)}`, SECRET, NOW));
  bad(() => verifyWebhook(body, `t=abc,v1=${sign('abc', body)}`, SECRET, NOW));
  // Without a clock the replay check would be skipped, so it is refused.
  for (const now of [NaN, undefined, null, Infinity, String(NOW)]) {
    bad(() => verifyWebhook(body, `t=${NOW},v1=${good}`, SECRET, now));
  }
});

test('verifyWebhook hashes the bytes as received, not a UTF-8 round trip of them', () => {
  // 0xff is not UTF-8: decoded and re-encoded it becomes three other bytes.
  const raw = Buffer.concat([Buffer.from('{"id":"evt_zz","note":"'), Buffer.from([0xff]), Buffer.from('"}')]);
  const sig = createHmac('sha256', SECRET).update(`${NOW}.`).update(raw).digest('hex');
  assert.equal(verifyWebhook(raw, `t=${NOW},v1=${sig}`, SECRET, NOW).id, 'evt_zz');
  const roundTrip = createHmac('sha256', SECRET).update(`${NOW}.${raw.toString('utf8')}`).digest('hex');
  assert.throws(() => verifyWebhook(raw, `t=${NOW},v1=${roundTrip}`, SECRET, NOW), (e) => e.code === 'bad_signature');
});

test('getSetupIntent expands its card', async () => {
  const calls = [];
  setStripeTransport(async (method, path, params) => { calls.push({ method, path, params }); return { id: 'seti_zz' }; });
  try {
    await getSetupIntent('seti_zz');
    assert.deepEqual(calls, [{ method: 'GET', path: '/setup_intents/seti_zz', params: { expand: ['payment_method'] } }]);
  } finally {
    setStripeTransport(null);
  }
});

test('getEvent reads one event back by its id', async () => {
  const calls = [];
  setStripeTransport(async (method, path, params) => { calls.push({ method, path, params }); return { id: 'evt_zz' }; });
  try {
    await getEvent('evt_zz');
    assert.deepEqual(calls, [{ method: 'GET', path: '/events/evt_zz', params: null }]);
  } finally {
    setStripeTransport(null);
  }
});

test('card fees take their own switch: a key alone is off, a key with STRIPE_CARD_FEES=on is on, a live key also needs the live switch', () => {
  const keys = ['STRIPE_SECRET_KEY', 'STRIPE_CARD_FEES', 'STRIPE_CARD_FEES_LIVE', 'STRIPE_PAYOUTS'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const set = (env) => { for (const k of keys) { if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; } };
  try {
    setStripeTransport(null);
    set({});
    assert.equal(cardFeesOn(), false, 'no key');
    set({ STRIPE_SECRET_KEY: 'sk_test_zz' });
    assert.equal(cardFeesOn(), false, 'the platform key alone does not start card fees');
    set({ STRIPE_SECRET_KEY: 'sk_test_zz', STRIPE_CARD_FEES: 'yes' });
    assert.equal(cardFeesOn(), false, 'only "on" switches it on');
    set({ STRIPE_SECRET_KEY: 'sk_test_zz', STRIPE_CARD_FEES: 'on' });
    assert.equal(cardFeesOn(), true, 'a test key with the switch');
    assert.equal(payoutsOn(), false, 'payroll keeps its own switch');
    set({ STRIPE_SECRET_KEY: 'sk_live_zz', STRIPE_CARD_FEES: 'on' });
    assert.equal(cardFeesOn(), false, 'a live key needs the live switch too');
    set({ STRIPE_SECRET_KEY: 'rk_live_zz', STRIPE_CARD_FEES: 'on' });
    assert.equal(cardFeesOn(), false, 'a restricted live key too');
    set({ STRIPE_SECRET_KEY: 'sk_live_zz', STRIPE_CARD_FEES: 'on', STRIPE_CARD_FEES_LIVE: 'on' });
    assert.equal(cardFeesOn(), true);
    set({ STRIPE_SECRET_KEY: 'sk_live_zz', STRIPE_CARD_FEES_LIVE: 'on' });
    assert.equal(cardFeesOn(), false, 'the live switch alone is not enough');
    setStripeTransport(async () => ({}));
    set({});
    assert.equal(cardFeesOn(), true, 'tests drive it through the stand-in');
  } finally {
    setStripeTransport(null);
    set(saved);
  }
});

test('getTransfer reads one transfer by its id', async () => {
  await recording(async (calls) => {
    await getTransfer('tr_zz/1');
    assert.deepEqual([calls[0].method, calls[0].path], ['GET', '/transfers/tr_zz%2F1']);
  });
});
