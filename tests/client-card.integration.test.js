/**
 * A card saved from a client's profile (Luis, 2026-12-03): on Stripe's own
 * page, kept on the client once Stripe says so, whichever of the webhook and
 * the console's return hears first, and then offered at checkout.
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';

import { cardDestination } from '../api/_lib/card-codes.js';
import { call, cleanup, hook, noStripe, quietEnv, setup, signed, stripe, visit } from './ticket-fixtures.js';

const skip = process.env.DATABASE_URL ? false : 'DATABASE_URL is not set';
let restore;
before(() => { restore = quietEnv(); });
after(() => { noStripe(); restore(); });

const op = (f, who, o) => call(f.cookie[who], 'PATCH', 'contacts', { id: f.contact.id, ...o });
const profile = async (f, who = 'nina') => (await call(f.cookie[who], 'GET', `contacts?id=${f.contact.id}`)).body.contact;
const sec = (ago) => Math.floor(Date.now() / 1000) - ago;
const card = (id, last4 = '1881', brand = 'visa', ago = 0) => ({ id, object: 'payment_method', created: sec(ago), card: { brand, last4, exp_month: 8, exp_year: 2098 } });
/** The client finishes Stripe's page. */
function finish(s, sid, pm) {
  const it = s.sessions[sid];
  it.setup_intent = { id: `seti_${sid}`, status: 'succeeded', customer: it.customer, payment_method: pm, metadata: it.params.setup_intent_data.metadata };
  return it.setup_intent;
}
const bare = (f) => f.db.query(
  `UPDATE contacts SET stripe_customer_id = NULL, card_pm_id = NULL, card_brand = NULL, card_last4 = NULL, card_exp_month = NULL,
          card_exp_year = NULL, card_on_file = false WHERE id = $1::uuid`, [f.contact.id]);
const sidOf = (r) => r.body.url.split('/').pop();

test('saved on Stripe, confirmed on the way back, and usable at checkout', { skip }, async () => {
  const f = await setup('cc1');
  const s = stripe();
  try {
    await bare(f);
    const v = await visit(f);
    assert.deepEqual([(await profile(f)).savedCard, (await profile(f)).canSaveCard], [null, true]);
    const r = await op(f, 'nina', { op: 'card-setup' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const sid = sidOf(r);
    const { params } = s.sessions[sid];
    assert.match(params.success_url, new RegExp(`/staff/clients\\?client=${f.contact.id}&card=saved&cs=\\{CHECKOUT_SESSION_ID\\}$`));
    assert.match(params.cancel_url, /&card=cancelled$/);
    assert.doesNotMatch(JSON.stringify(params.custom_text), /no-show|miss your appointment|cancel/i, 'no fee is agreed to here');
    assert.match(params.custom_text.submit.message, /not charged now/);

    // Back too early: nothing is kept, and it says so.
    assert.deepEqual((await op(f, 'nina', { op: 'card-confirm', session: sid })).body, { ok: false, card: null });
    const si = finish(s, sid, card('pm_zz_new'));
    const kept = { brand: 'visa', last4: '1881', expMonth: 8, expYear: 2098 };
    assert.deepEqual((await op(f, 'nina', { op: 'card-confirm', session: sid })).body, { ok: true, card: kept });
    // Stripe's two events and a reload of the page change nothing more.
    s.other = (c) => (c.path.startsWith('/setup_intents/') ? si : assert.fail(c.path));
    assert.equal((await hook('checkout.session.completed', s.sessions[sid])).status, 200);
    assert.equal((await hook('setup_intent.succeeded', si)).status, 200);
    assert.equal((await op(f, 'nina', { op: 'card-confirm', session: sid })).body.ok, true);

    const now = await profile(f);
    assert.deepEqual([now.savedCard, now.cardOnFile], [kept, true]);
    const { rows } = await f.db.query(
      'SELECT field, who_name, new_value FROM contact_changes WHERE contact_id = $1::uuid', [f.contact.id]);
    assert.deepEqual(rows, [{ field: 'card_saved', who_name: 'ZZ TP nina', new_value: 'Visa ending 1881' }]);
    const { body } = await call(f.cookie.nina, 'GET', `contacts?id=${f.contact.id}`);
    assert.match(JSON.stringify(body), /"Card saved"/);
    // Saved at the salon, so no code proves it is them online: never offered for that.
    assert.equal(await cardDestination(f.db, f.t.id, f.contact.id), null);

    const c = (await call(f.cookie.nina, 'GET', `checkout?ref=${v.ref}`)).body;
    assert.deepEqual(c.cards, [{ card: 'client', brand: 'visa', last4: '1881' }]);
    const paid = await call(f.cookie.nina, 'POST', 'checkout', {
      ref: v.ref, action: 'pay', requestId: crypto.randomUUID(), method: 'card', card: 'client', last4: '1881', authorized: true, consent: signed(10000), tipCents: 0, totalCents: 10000,
    });
    assert.equal(paid.body.ok, true, JSON.stringify(paid.body));
    const pi = s.calls.find((x) => x.method === 'POST' && x.path === '/payment_intents').params;
    assert.deepEqual([pi.payment_method, pi.customer], ['pm_zz_new', s.sessions[sid].customer]);

    // Card on file switched off: the client asked for it not to be used.
    const v2 = await visit(f);
    await op(f, 'nina', { op: 'card', cardOnFile: false });
    assert.deepEqual((await call(f.cookie.nina, 'GET', `checkout?ref=${v2.ref}`)).body.cards, []);
    assert.equal((await profile(f)).savedCard, null);
  } finally { noStripe(); await cleanup('cc1'); }
});

test('the webhook alone is enough, and a new card takes the old one’s place', { skip }, async () => {
  const f = await setup('cc2');
  const s = stripe();
  try {
    const sid = sidOf(await op(f, 'owner', { op: 'card-setup' }));
    assert.equal(s.customers, 0, 'the customer they already have');
    const si = finish(s, sid, card('pm_zz_two', '5454', 'mastercard', 600));
    s.other = () => si;
    assert.equal((await hook('setup_intent.succeeded', si)).body.result, 'saved');
    assert.equal((await hook('checkout.session.completed', s.sessions[sid])).body.result, 'ignored');
    assert.equal((await profile(f, 'owner')).savedCard.last4, '5454');
    // An older page finished afterwards, or heard of late, does not bring the old card back.
    assert.equal((await op(f, 'owner', { op: 'card-confirm', session: sid })).body.card.last4, '5454');
    await f.db.query("UPDATE contacts SET card_saved_at = now() - interval '9 minutes' WHERE id = $1::uuid", [f.contact.id]);
    const second = sidOf(await op(f, 'owner', { op: 'card-setup' }));
    finish(s, second, card('pm_zz_three', '0005', 'amex'));
    assert.equal((await op(f, 'owner', { op: 'card-confirm', session: second })).body.card.last4, '0005');
    assert.equal((await hook('checkout.session.completed', s.sessions[sid])).body.result, 'ignored');
    assert.equal((await profile(f, 'owner')).savedCard.last4, '0005');
  } finally { noStripe(); await cleanup('cc2'); }
});

test('only for a client in their own book, only their own page, and only while cards are on', { skip }, async () => {
  const f = await setup('cc3');
  noStripe();
  try {
    await visit(f);
    let r = await op(f, 'nina', { op: 'card-setup' });
    assert.deepEqual([r.status, r.body.code], [409, 'CHARGES_OFF'], 'no Stripe key');
    assert.equal((await profile(f)).canSaveCard, false);
    const s = stripe();
    process.env.TICKET_CHECKOUT = 'off';
    r = await op(f, 'nina', { op: 'card-setup' });
    assert.deepEqual([r.status, r.body.code], [409, 'CHECKOUT_OFF']);
    process.env.TICKET_CHECKOUT = 'on';
    assert.equal((await op(f, 'rosa', { op: 'card-setup' })).status, 404, "not in rosa's book");

    // Somebody else's session, pasted: nothing happens to this client.
    const { rows: [other] } = await f.db.query(
      "INSERT INTO contacts (tenant_id, name, email, source, status) VALUES ($1::uuid, 'ZZ TP Other', 'zz-tp-cc3-o@example.com', 'test', 'booked') RETURNING id", [f.t.id]);
    const sid = sidOf(await call(f.cookie.owner, 'PATCH', 'contacts', { id: other.id, op: 'card-setup' }));
    finish(s, sid, card('pm_zz_theirs'));
    assert.deepEqual((await op(f, 'owner', { op: 'card-confirm', session: sid })).body, { ok: false, card: null });
    assert.equal((await profile(f, 'owner')).savedCard.last4, '4242');
    assert.equal((await op(f, 'owner', { op: 'card-confirm', session: 'cs_../x' })).status, 400);

    s.down = true;
    r = await op(f, 'nina', { op: 'card-setup' });
    assert.equal(r.status, 502, JSON.stringify(r.body));
  } finally { process.env.TICKET_CHECKOUT = 'on'; noStripe(); await cleanup('cc3'); }
});
