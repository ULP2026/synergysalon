/**
 * A paid visit on the books (visit-money.js): each person's balance and the
 * rent withheld are written from visitShare as differences, so recording the
 * same thing twice writes nothing, and Luis's own figures come out to the
 * cent ($100 of services, a $20 tip, Stripe's fee $3.78, shared as Luis set
 * out on 2026-12-05: $2.20 on the stylist's part, $1.58 on the salon's).
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';

import { transaction } from '../api/_lib/db.js';
import { addStaffPay, balanceRows, ledgerBalance, recordShare, staffPay, undoStaffPay } from '../api/_lib/visit-money.js';
import { arrange, cleanup, renter, setup, visit, written } from './ticket-fixtures.js';

const skip = process.env.DATABASE_URL ? false : 'DATABASE_URL is not set';
// These tests are about the ledger's arithmetic, so payouts are live from
// long before any visit here. Without PAYOUTS_FROM nothing is payable at all
// (Chief, 2026-12-07); tests/payroll-payable.integration.test.js covers that.
let savedFrom;
before(() => { savedFrom = process.env.PAYOUTS_FROM; process.env.PAYOUTS_FROM = '2020-01-01T00:00:00Z'; });
after(() => { if (savedFrom === undefined) delete process.env.PAYOUTS_FROM; else process.env.PAYOUTS_FROM = savedFrom; });
const PAY = {
  nina: { payType: 'commission', stylistPct: 50 },
  rosa: renter(6000),
};

async function paid(f, name, o = {}) {
  const a = await visit(f, name, o.service ?? 10000);
  const method = o.method || 'card';
  const { rows: [p] } = await f.db.query(
    `INSERT INTO visit_payments (tenant_id, appointment_id, stylist_id, request_id, method, status, service_cents, tip_cents,
                                 arrangement, kept_by, stripe_fee_cents, charged_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, gen_random_uuid(), $4::text, 'paid', $5::int, $6::int, $7::jsonb, $8::text, $9::int, now())
     RETURNING id`,
    [f.t.id, a.id, f.chairs[name].id, method, o.service ?? 10000, o.tip ?? 2000, JSON.stringify(PAY[name]),
      method === 'card' ? null : o.keptBy || 'salon', method === 'card' ? (o.fee === undefined ? 378 : o.fee) : null]);
  return p.id;
}
const record = (id, kind = 'visit') => transaction((c) => recordShare(c, id, kind));
const now = (f, id, sql) => f.db.query(`UPDATE visit_payments SET ${sql} WHERE id = $1::uuid`, [id]);
const bal = (f, name) => ledgerBalance(f.users[name]);

test("Luis's figures: $67.80 at 50%, and $56.22 with $60 of rent withheld", { skip }, async () => {
  const f = await setup('money1');
  try {
    await arrange(f, 'rosa', PAY.rosa);
    const a = await paid(f, 'nina');
    const b = await paid(f, 'rosa');
    await record(a); await record(a);
    await record(b); await record(b);
    assert.deepEqual((await written(f, a)).entries, [['visit', 6780]], 'once, however often it is recorded');
    const r = await written(f, b);
    assert.deepEqual([r.entries, r.rentHeld, r.p.rent_held_cents], [[['visit', 5622]], 6000, 6000]);
    assert.equal((await bal(f, 'nina')).availableCents, 6780);
    assert.equal((await bal(f, 'rosa')).availableCents, 5622);
    // The rent is paid: the next visit is the renter's whole.
    const c = await paid(f, 'rosa');
    await record(c);
    assert.equal((await written(f, c)).balance, 11622);
  } finally { await cleanup('money1'); }
});

test('rent one visit cannot cover is carried to the next', { skip }, async () => {
  const f = await setup('money2');
  try {
    await arrange(f, 'rosa', PAY.rosa);
    const a = await paid(f, 'rosa', { service: 4000, tip: 1000 });
    await record(a);
    let w = await written(f, a);
    // Luis, 2026-12-05: rent comes out of the service share first, then the tip.
    assert.deepEqual([w.rentHeld, w.balance], [4000 - 378 + 1000, 0], 'the tip covers rent once the share is used up');
    const b = await paid(f, 'rosa', { service: 4000, tip: 0 });
    await record(b);
    w = await written(f, b);
    assert.deepEqual([w.rentHeld, w.balance], [6000 - 4622, 4000 - 378 - 1378]);
  } finally { await cleanup('money2'); }
});

test('a refund, a dispute and its end each write only what changed', { skip }, async () => {
  const f = await setup('money3');
  try {
    await arrange(f, 'rosa', PAY.rosa);
    const a = await paid(f, 'rosa');
    await record(a);
    await now(f, a, 'refunded_cents = 6000');
    await record(a, 'refund');
    let w = await written(f, a);
    // $40 of service left, the $3.78 fee out of it, the rest and then the tip to rent.
    assert.deepEqual([w.entries, w.rentHeld], [[['visit', 5622], ['refund', 0 - 5622]], 4000 - 378 + 2000]);
    await now(f, a, "status = 'disputed'");
    await record(a, 'dispute'); await record(a, 'dispute');
    w = await written(f, a);
    assert.deepEqual([w.balance, w.rentHeld], [0, 5622], 'held while the bank decides');
    await now(f, a, "status = 'paid'");
    await record(a, 'dispute_won');
    assert.equal((await written(f, a)).balance, 0, 'the tip went to rent');
    await now(f, a, "status = 'dispute_lost'");
    await record(a, 'dispute_lost');
    w = await written(f, a);
    assert.deepEqual([w.balance, w.rentHeld], [-378, 0], "Stripe keeps its fee; the rent is owed again");
    assert.equal((await bal(f, 'rosa')).availableCents, 0, 'never below nothing');
    assert.equal((await bal(f, 'rosa')).owedCents, 378);
  } finally { await cleanup('money3'); }
});

test("cash: what the salon kept is never paid out, the stylist's pocket owes the commission", { skip }, async () => {
  const f = await setup('money4');
  try {
    await arrange(f, 'rosa', PAY.rosa);
    const a = await paid(f, 'nina', { method: 'cash', keptBy: 'salon' });
    const b = await paid(f, 'nina', { method: 'outside_card', keptBy: 'stylist' });
    const c = await paid(f, 'rosa', { method: 'cash', keptBy: 'stylist' });
    for (const id of [a, b, c]) await record(id);
    assert.equal((await written(f, a)).balance, 7000);
    assert.equal((await written(f, b)).balance, -5000);
    const w = await written(f, c);
    assert.deepEqual([w.balance, w.rentHeld], [0, 0], 'no rent from money the salon never held');
    // Chief, 2026-12-08: cash the salon kept never went through Stripe, so it
    // is written to the ledger but never paid out; the stylist's own cash
    // still owes the salon its share.
    const n = await bal(f, 'nina');
    assert.deepEqual([n.availableCents, n.owedCents], [0, 5000]);
  } finally { await cleanup('money4'); }
});

test("a card payment waits for Stripe's own figure", { skip }, async () => {
  const f = await setup('money5');
  try {
    const a = await paid(f, 'nina', { fee: null });
    assert.equal(await record(a), null);
    assert.deepEqual((await written(f, a)).entries, []);
    assert.equal((await bal(f, 'nina')).settling, 1);
    await now(f, a, 'stripe_fee_cents = 378');
    await record(a);
    assert.equal((await written(f, a)).balance, 6780);
    assert.equal((await bal(f, 'nina')).settling, 0);
  } finally { await cleanup('money5'); }
});

test('two visits settled at once never withhold the same rent twice', { skip }, async () => {
  const f = await setup('money6');
  try {
    await arrange(f, 'rosa', PAY.rosa);
    const ids = [await paid(f, 'rosa'), await paid(f, 'rosa')];
    await Promise.all([...ids, ...ids].map((id) => record(id).catch((e) => { throw e; })));
    const both = await Promise.all(ids.map((id) => written(f, id)));
    assert.equal(both[0].rentHeld + both[1].rentHeld, 6000);
    assert.equal(both[0].balance + both[1].balance, 2 * 11622 - 6000);
  } finally { await cleanup('money6'); }
});

test('the list behind a balance adds up to it', { skip }, async () => {
  const f = await setup('money7');
  try {
    const a = await paid(f, 'nina');
    const b = await paid(f, 'nina', { method: 'cash', keptBy: 'stylist' });
    await record(a); await record(b);
    const rows = await balanceRows(f.users.nina);
    // $67.80 from the card visit (Luis, 2026-12-05: each side pays its part
    // of the fee) and minus the $50 commission on the cash the stylist kept.
    assert.equal(rows.totalCents, 1780);
    assert.equal(rows.rows.reduce((n, r) => n + r.cents, 0), 1780);
    const card = rows.rows.find((r) => r.id === a);
    // The line reads as it adds up: their part of the fee, and the salon's commission.
    assert.deepEqual([card.client, card.service, card.serviceCents, card.tipCents, card.stripeFeeCents, card.salonCents, card.rentCents, card.cents],
      ['ZZ TP Client', 'ZZ cut', 10000, 2000, 220, 5000, 0, 6780]);
    assert.equal((await balanceRows(f.users.rosa)).count, 0, "never anybody else's");
  } finally { await cleanup('money7'); }
});

test('the owner adds pay for somebody without a chair, once a press, and can undo it once', { skip }, async () => {
  const f = await setup('money8');
  try {
    const { owner, manager, desk, nina } = f.users;
    const ask = { staffId: desk.id, amountCents: 25000, note: 'Week of Dec 1', requestId: randomUUID() };
    await assert.rejects(addStaffPay(f.t, manager, ask), (e) => e.status === 403);
    await assert.rejects(addStaffPay(f.t, owner, { ...ask, staffId: nina.id }), (e) => e.status === 409 && e.code === 'HAS_CHAIR');
    for (const amountCents of [0, -5, 1.5, 100000001, null]) {
      await assert.rejects(addStaffPay(f.t, owner, { ...ask, amountCents }), (e) => e.status === 400);
    }
    await addStaffPay(f.t, owner, ask);
    await addStaffPay(f.t, owner, ask);
    assert.equal((await bal(f, 'desk')).availableCents, 25000);
    const list = await staffPay(f.t);
    assert.deepEqual(list.people.map((p) => [p.name, p.balanceCents]).find((p) => p[0] === 'ZZ TP desk'), ['ZZ TP desk', 25000]);
    assert.ok(!list.people.some((p) => p.id === nina.id));
    assert.equal(list.entries.length, 1);
    await assert.rejects(undoStaffPay(f.t, manager, list.entries[0].id), (e) => e.status === 403);
    await undoStaffPay(f.t, owner, list.entries[0].id);
    await assert.rejects(undoStaffPay(f.t, owner, list.entries[0].id), (e) => e.status === 409);
    assert.equal((await bal(f, 'desk')).availableCents, 0);
    const after = (await staffPay(f.t)).entries;
    assert.deepEqual(after.map((e) => [e.amountCents, e.undone, e.by]), [[25000, true, 'ZZ TP owner']]);
  } finally { await cleanup('money8'); }
});
