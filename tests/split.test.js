import assert from 'node:assert/strict';
import test from 'node:test';

import { reversalsFor, splitCharge } from '../api/_lib/split.js';

const com60 = { payType: 'commission', stylistPct: 60 };
const rent = { payType: 'booth_renter', rentCents: 20000, rentPeriod: 'week', rentStartsOn: '2026-11-02' };
const base = { grossCents: 10000, stripeFeeCents: 320 };
const pick = (r, ...k) => Object.fromEntries(k.map((x) => [x, r[x]]));

// Luis, 2026-12-05: Stripe's fee is split, each side paying it on its own
// part, the no-show fee included. 60% of $3.20 is the stylist's $1.92.
test('commission 60% on $100: each side pays the fee on its own part', () => {
  const r = splitCharge({ ...base, arrangement: com60 });
  assert.deepEqual(pick(r, 'salonCents', 'stylistCents', 'rentCents'), { salonCents: 3872, stylistCents: 5808, rentCents: 0 });
});
test('booth renter, no rent due', () => {
  const r = splitCharge({ ...base, arrangement: rent });
  assert.deepEqual(pick(r, 'salonCents', 'stylistCents', 'rentCents'), { salonCents: 0, stylistCents: 9680, rentCents: 0 });
});
test('booth renter, $200 rent due, one $100 payment', () => {
  const r = splitCharge({ ...base, arrangement: rent, rentDueCents: 20000 });
  assert.deepEqual(pick(r, 'salonCents', 'stylistCents', 'rentCents'), { salonCents: 0, stylistCents: 0, rentCents: 9680 });
});
test('booth renter, $103.20 rent left, then a second payment', () => {
  let r = splitCharge({ ...base, arrangement: rent, rentDueCents: 10320 });
  assert.equal(r.rentCents, 9680);
  assert.equal(r.stylistCents, 0);
  r = splitCharge({ ...base, arrangement: rent, rentDueCents: 640 });
  assert.equal(r.rentCents, 640);
  assert.equal(r.stylistCents, 9040);
});
test('a large fee on a small charge is still shared, so neither side goes below zero', () => {
  const r = splitCharge({ grossCents: 500, stripeFeeCents: 320, arrangement: { payType: 'commission', stylistPct: 50 } });
  assert.equal(r.stylistCents, 90);
  assert.equal(r.salonCents, 90);
});
test('case 9: platform debit and booth rent owed', () => {
  let r = splitCharge({ ...base, arrangement: com60, platformDueCents: 100 });
  assert.deepEqual(pick(r, 'salonCents', 'platformCents', 'stylistCents'), { salonCents: 3872, platformCents: 100, stylistCents: 5708 });
  r = splitCharge({ ...base, arrangement: rent, rentDueCents: 5000 });
  assert.deepEqual(pick(r, 'rentCents', 'stylistCents'), { rentCents: 5000, stylistCents: 4680 });
});
test('refund fee carried by a commission stylist', () => {
  const r = splitCharge({ ...base, arrangement: com60, platformDueCents: 320 });
  assert.equal(r.platformCents, 320);
  assert.equal(r.stylistCents, 5488);
});
test('commission ignores rent due; bad input throws', () => {
  assert.equal(splitCharge({ ...base, arrangement: com60, rentDueCents: 999 }).rentCents, 0);
  assert.throws(() => splitCharge({ ...base, arrangement: null }), /Set the stylist's pay arrangement first\./);
  assert.throws(() => splitCharge({ ...base, grossCents: 1.5, arrangement: com60 }), TypeError);
  assert.throws(() => splitCharge({ ...base, grossCents: -1, arrangement: com60 }), TypeError);
});
test('a Stripe fee bigger than the charge is refused, not booked as a salon loss', () => {
  assert.throws(() => splitCharge({ grossCents: 300, stripeFeeCents: 301, arrangement: com60 }), RangeError);
  assert.deepEqual(splitCharge({ grossCents: 300, stripeFeeCents: 300, arrangement: com60 }),
    { salonCents: 0, stylistCents: 0, rentCents: 0, platformCents: 0 });
});
test('the invariant holds for 200 seeded inputs', () => {
  let s = 12345;
  const rnd = (max) => { s = (s * 1103515245 + 12345) % 2147483648; return s % (max + 1); };
  for (let i = 0; i < 200; i += 1) {
    const grossCents = rnd(50000);
    const arrangement = i % 2 ? { payType: 'commission', stylistPct: rnd(100) } : rent;
    const input = {
      grossCents, stripeFeeCents: rnd(grossCents), arrangement,
      // Up to half the charge, so most draws leave the stylist something and
      // the partial-withholding branches are exercised, not only "takes all".
      rentDueCents: rnd(Math.floor(grossCents / 2)), platformDueCents: rnd(Math.floor(grossCents / 2)),
    };
    const r = splitCharge(input);
    for (const v of Object.values(r)) assert.ok(Number.isInteger(v) && v >= 0, JSON.stringify([input, r]));
    assert.equal(r.salonCents + r.stylistCents + r.rentCents + r.platformCents, grossCents - input.stripeFeeCents, JSON.stringify([input, r]));
  }
});
test('reversalsFor: half refund, and never more than is left', () => {
  const t = [{ kind: 'stylist', amount_cents: 5680, reversed_cents: 0 }, { kind: 'salon', amount_cents: 4000, reversed_cents: 0 }];
  assert.deepEqual(reversalsFor(t, 5000, 10000), [{ kind: 'stylist', cents: 2840 }, { kind: 'salon', cents: 2000 }]);
  t[0].reversed_cents = 5000;
  assert.deepEqual(reversalsFor(t, 5000, 10000), [{ kind: 'stylist', cents: 680 }, { kind: 'salon', cents: 2000 }]);
});

test('an exact half-cent of commission goes to the stylist', () => {
  // 750 at 33.8% is 253.5: the stylist's share rounds up to 254, the salon keeps 496.
  const r = splitCharge({ grossCents: 750, stripeFeeCents: 0, arrangement: { payType: 'commission', stylistPct: 33.8 } });
  assert.equal(r.salonCents, 496);
  assert.equal(r.stylistCents, 254);
});
test('a whole-cent commission is exact', () => {
  const r = splitCharge({ grossCents: 10000, stripeFeeCents: 0, arrangement: com60 });
  assert.equal(r.salonCents, 4000);
  assert.equal(r.stylistCents, 6000);
});
const total = (xs) => xs.reduce((n, x) => n + x.cents, 0);
test('reversals never add up to more than the refund', () => {
  // Two 1-cent transfers on a 2-cent charge, 1 refunded: rounding each half up would reverse 2.
  const a = reversalsFor([{ kind: 'stylist', amount_cents: 1 }, { kind: 'salon', amount_cents: 1 }], 1, 2);
  assert.equal(total(a), 1);
  // 253 + 497 of 750, 375 refunded: 126.5 and 248.5; the spare cent goes to the larger transfer.
  const b = reversalsFor([{ kind: 'stylist', amount_cents: 253 }, { kind: 'salon', amount_cents: 497 }], 375, 750);
  assert.deepEqual(b.map((x) => x.cents), [126, 249]);
  assert.equal(total(b), 375);
});
test('reversals are capped at what is left on each transfer, and huge amounts do not overflow', () => {
  const a = reversalsFor([{ kind: 'stylist', amount_cents: 100, reversed_cents: 90 }, { kind: 'salon', amount_cents: 100 }], 100, 200);
  assert.deepEqual(a.map((x) => x.cents), [10, 50]);
  const big = reversalsFor([{ kind: 'stylist', amount_cents: 9e15 }], 9e15, 9e15);
  assert.equal(big[0].cents, 9e15);
});
