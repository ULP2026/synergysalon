/**
 * The pay an owner chooses while adding a stylist (Luis, 2026-12-03): kept
 * until they have a chair, then on the chair, where Settings, Money, Stylist
 * pay reads and changes it, with rent counted from the day it was chosen.
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';

import { transaction } from '../api/_lib/db.js';
import { syncStylist } from '../api/_lib/roster.js';
import { call, cleanup, day, quietEnv, setup } from './ticket-fixtures.js';

const skip = process.env.DATABASE_URL ? false : 'DATABASE_URL is not set';
let restore;
before(() => { restore = quietEnv(); });
after(() => restore());

const add = (f, who, name, o = {}) => call(f.cookie[who], 'POST', 'team', {
  action: 'create', name: `ZZ TP ${name}`, email: `zz-tp-${f.key}-${name}@example.com`, phone: '8135550142', role: 'stylist', ...o,
});
const money = async (f, who = 'owner') => (await call(f.cookie[who], 'GET', 'money')).body;
const CUTS = { cuts: { on: true, price: null } };

test('commission or booth rent, chosen while adding a stylist who has no chair yet', { skip }, async () => {
  const f = await setup('inv1');
  try {
    const RENT = { payType: 'booth_renter', rentCents: 20000, rentStartsOn: day(-30) };
    const ana = await add(f, 'owner', 'ana', { pay: { payType: 'commission', stylistPct: 45 } });
    const bea = await add(f, 'owner', 'bea', { pay: RENT });
    assert.deepEqual([ana.status, bea.status], [201, 201], JSON.stringify([ana.body, bea.body]));
    const kept = { ...RENT, rentPeriod: 'week' };
    let m = await money(f);
    assert.deepEqual(m.pendingPay, [
      { staffId: ana.body.member.id, name: 'ZZ TP ana', arrangement: { payType: 'commission', stylistPct: 45 } },
      { staffId: bea.body.member.id, name: 'ZZ TP bea', arrangement: kept },
    ]);
    assert.equal((await money(f, 'nina')).pendingPay, undefined, "nobody else's business");

    // A typo is put right before the chair exists.
    const patch = (who, body) => call(f.cookie[who], 'PATCH', 'money', body);
    const fix = { staff: ana.body.member.id, arrangement: { payType: 'commission', stylistPct: 55 } };
    assert.equal((await patch('nina', fix)).status, 403);
    assert.equal((await patch('owner', { ...fix, arrangement: { payType: 'commission', stylistPct: 155 } })).status, 400);
    assert.deepEqual((await patch('owner', fix)).body, { ok: true, arrangement: fix.arrangement });

    // They switch a service on: the chair is made, and carries it.
    await f.db.query(
      "UPDATE staff_users SET pay_arrangement = jsonb_set(pay_arrangement, '{savedOn}', to_jsonb($2::text)) WHERE id = $1::uuid", [bea.body.member.id, day(-8)]);
    for (const r of [ana, bea]) {
      await transaction((c) => syncStylist(c, f.t.id, { id: r.body.member.id, name: r.body.member.name }, { services: CUTS }));
    }
    const { rows } = await f.db.query(
      `SELECT s.name, s.pay_type, s.stylist_pct::float AS pct, s.rent_cents, s.rent_period, to_char(s.rent_starts_on, 'YYYY-MM-DD') AS starts,
              to_char(s.rent_accrues_from, 'YYYY-MM-DD') AS accrues, u.pay_arrangement
         FROM stylists s JOIN staff_users u ON u.id = s.staff_user_id WHERE s.tenant_id = $1::uuid AND s.name IN ('ZZ TP ana', 'ZZ TP bea') ORDER BY s.name`, [f.t.id]);
    assert.deepEqual(rows, [
      { name: 'ZZ TP ana', pay_type: 'commission', pct: 55, rent_cents: null, rent_period: null, starts: null, accrues: null, pay_arrangement: null },
      { name: 'ZZ TP bea', pay_type: 'booth_renter', pct: null, rent_cents: 20000, rent_period: 'week', starts: day(-30), accrues: day(-8), pay_arrangement: null },
    ]);
    m = await money(f);
    assert.deepEqual(m.pendingPay, []);
    // Two weeks begun since it was chosen (the one holding that day, and the next), not the four since the date typed.
    assert.equal(m.stylists.find((s) => s.name === 'ZZ TP bea').rentDueCents, 40000);
    assert.equal((await patch('owner', fix)).body.code, 'HAS_CHAIR');

    // A change made in Money afterwards is not undone by the next save of their services.
    const slug = m.stylists.find((s) => s.name === 'ZZ TP ana').slug;
    await patch('owner', { stylist: slug, arrangement: { payType: 'commission', stylistPct: 60 } });
    await transaction((c) => syncStylist(c, f.t.id, { id: ana.body.member.id, name: 'ZZ TP ana' }, { services: CUTS }));
    assert.equal((await money(f)).stylists.find((s) => s.slug === slug).arrangement.stylistPct, 60);
  } finally { await cleanup('inv1'); }
});

test('added with their services on, the chair has the pay at once; without pay it is as before', { skip }, async () => {
  const f = await setup('inv2');
  try {
    assert.equal((await add(f, 'owner', 'cleo', { services: CUTS, pay: { payType: 'commission', stylistPct: 40 } })).status, 201);
    assert.equal((await add(f, 'owner', 'dora', { services: CUTS })).status, 201);
    const m = await money(f);
    const of = (n) => m.stylists.find((s) => s.name === `ZZ TP ${n}`).arrangement;
    assert.deepEqual([of('cleo'), of('dora'), m.pendingPay], [{ payType: 'commission', stylistPct: 40 }, null, []]);
  } finally { await cleanup('inv2'); }
});

test('with ticket payments off nobody is asked how a stylist is paid, and none is kept', { skip }, async () => {
  const f = await setup('inv4');
  try {
    assert.equal((await call(f.cookie.owner, 'GET', 'me')).body.salon.checkout, true);
    delete process.env.TICKET_CHECKOUT;
    assert.equal('checkout' in (await call(f.cookie.owner, 'GET', 'me')).body.salon, false);
    assert.equal((await add(f, 'owner', 'gail', { pay: { payType: 'commission', stylistPct: 40 } })).body.code, 'CHECKOUT_OFF');
    assert.equal((await add(f, 'owner', 'gail')).status, 201);
  } finally { process.env.TICKET_CHECKOUT = 'on'; await cleanup('inv4'); }
});

test('pay that does not make sense, or is not theirs to set, adds nobody', { skip }, async () => {
  const f = await setup('inv3');
  try {
    const pay = { payType: 'commission', stylistPct: 40 };
    for (const [who, o, status] of [
      ['owner', { pay: { payType: 'commission' } }, 400],
      ['owner', { pay: { payType: 'booth_renter', rentCents: 100 } }, 400],
      ['owner', { pay: 'half' }, 400],
      ['owner', { pay, role: 'front_desk' }, 400],
      ['manager', { pay }, 403], ['nina', { pay }, 403],
    ]) {
      assert.equal((await add(f, who, 'eva', o)).status, status, JSON.stringify([who, o]));
    }
    const { rows } = await f.db.query("SELECT 1 FROM staff_users WHERE tenant_id = $1::uuid AND name = 'ZZ TP eva'", [f.t.id]);
    assert.equal(rows.length, 0);
  } finally { await cleanup('inv3'); }
});
