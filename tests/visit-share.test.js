/**
 * What one paid visit leaves the stylist (ClickUp 1k58pwrfa1g), checked
 * against Luis's own figures: $100 of service, a $20 tip, Stripe's $3.78.
 *
 * Luis's rules of 2026-12-05 (Chief, 80140072596417): Stripe's fee is split,
 * each side paying it on its own part (the salon on its commission, the
 * stylist on their share and tip), and a booth renter's tips can cover rent,
 * after the service share. Commission never comes from a tip.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { visitShare } from '../api/_lib/visit-share.js';

const half = { payType: 'commission', stylistPct: 50 };
const renter = { payType: 'booth_renter', rentCents: 6000, rentPeriod: 'week', rentStartsOn: '2026-12-07' };
const card = { serviceCents: 10000, tipCents: 2000, stripeFeeCents: 378, method: 'card' };

test('commission: Chief\'s worked example, $100 + $20 tip at 50%, each side pays the fee on its own part', () => {
  // $3.78 on $120: the salon's $50 carries $1.575, the stylist's $70 $2.205.
  // The half cent goes to the stylist, as everywhere in the split.
  const s = visitShare({ ...card, arrangement: half });
  assert.equal(s.feeCents, 220, "the stylist's part of the fee");
  assert.equal(s.salonFeeCents, 158, "the salon's part");
  assert.equal(s.stylistCents, 6780, '$50 - $2.20 + the whole $20 tip');
  assert.equal(s.salonCents, 4842, '$50 - $1.58');
  assert.equal(s.stylistCents + s.salonCents + s.feeCents + s.salonFeeCents, 12000, 'every cent is somewhere');
});

test('booth renter: the whole service and tip are theirs, so the whole fee is; then rent, from the service first, then the tip', () => {
  const s = visitShare({ ...card, arrangement: renter, rentDueCents: 6000 });
  assert.equal(s.rentCents, 6000);
  assert.equal(s.stylistCents, 5622);
  // More rent than the service can cover: the tip covers rent too, and what
  // is still owed carries.
  const big = visitShare({ ...card, arrangement: renter, rentDueCents: 50000 });
  assert.equal(big.rentCents, 11622);
  assert.equal(big.stylistCents, 0);
  // Rent the service covers leaves the tip alone.
  assert.equal(visitShare({ ...card, arrangement: renter, rentDueCents: 9622 }).stylistCents, 2000);
});

test('a small share pays only its own part of the fee, and nobody owes on a first payment', () => {
  const low = { payType: 'commission', stylistPct: 10 };
  // $1 share + $20 tip of $30: 70% of $1.17 is 81.9 cents.
  const s = visitShare({ serviceCents: 1000, tipCents: 2000, stripeFeeCents: 117, method: 'card', arrangement: low });
  assert.equal(s.stylistCents, 100 - 82 + 2000);
  assert.equal(s.salonCents, 900 - 35);
  const none = visitShare({ serviceCents: 1000, tipCents: 0, stripeFeeCents: 59, method: 'card', arrangement: { payType: 'commission', stylistPct: 0 } });
  assert.equal(none.stylistCents, 0, 'a first payment never leaves somebody owing');
  assert.equal(none.salonCents, 941);
});

test('cash or an outside card: no Stripe fee, and who kept the money decides what is owed', () => {
  const cash = { serviceCents: 10000, tipCents: 2000, method: 'cash', stripeFeeCents: 0 };
  assert.equal(visitShare({ ...cash, keptBy: 'salon', arrangement: half }).stylistCents, 7000);
  assert.equal(visitShare({ ...cash, keptBy: 'salon', arrangement: renter, rentDueCents: 6000 }).stylistCents, 6000);
  // The stylist has it all in hand: a commission is owed back, rent is not taken from money the salon never held.
  const own = visitShare({ ...cash, keptBy: 'stylist', arrangement: half });
  assert.equal(own.stylistCents, -5000);
  const rent = visitShare({ ...cash, keptBy: 'stylist', arrangement: renter, rentDueCents: 6000 });
  assert.equal(rent.stylistCents, 0);
  assert.equal(rent.rentCents, 0);
});

test('a refund comes off the service first, then the tip, and Stripe keeps its fee', () => {
  // $40 back: $60 of service left. Each side still carries its part of the fee.
  const part = visitShare({ ...card, arrangement: half, refundedCents: 4000 });
  assert.equal(part.stylistCents, 3000 - 220 + 2000);
  assert.equal(part.salonCents, 3000 - 158);
  // $110 back: no service left, $10 of the tip.
  assert.equal(visitShare({ ...card, arrangement: half, refundedCents: 11000 }).stylistCents, 1000 - 220);
  // All of it: each side carries its part of the fee Stripe kept, and nothing else.
  const all = visitShare({ ...card, arrangement: half, refundedCents: 12000 });
  assert.equal(all.stylistCents, -220);
  assert.equal(all.salonCents, -158);
});

test('a refund gives back rent the service and tip no longer cover, and never takes more', () => {
  const s = visitShare({ ...card, arrangement: renter, rentHeldCents: 6000, rentDueCents: 99999, refundedCents: 7000 });
  assert.equal(s.rentCents, 3000 - 378 + 2000);
  assert.equal(s.stylistCents, 0);
  // Into the tip as well: $3,000 of service gone and $10 of the tip.
  const deep = visitShare({ ...card, arrangement: renter, rentHeldCents: 6000, rentDueCents: 99999, refundedCents: 11000 });
  assert.equal(deep.rentCents, 1000 - 378);
  assert.equal(deep.stylistCents, 0);
  assert.equal(visitShare({ ...card, arrangement: renter, rentHeldCents: 6000, rentDueCents: 99999 }).rentCents, 6000, 'what was withheld, not today\'s rent');
});

test('a disputed payment is held, a lost one is gone with its fee', () => {
  assert.equal(visitShare({ ...card, arrangement: half, status: 'disputed' }).stylistCents, 0);
  assert.equal(visitShare({ ...card, arrangement: half, status: 'dispute_lost' }).stylistCents, -220);
  assert.equal(visitShare({ ...card, arrangement: renter, rentHeldCents: 6000, status: 'dispute_lost' }).rentCents, 0);
  assert.equal(visitShare({ ...card, arrangement: renter, rentHeldCents: 6000, status: 'disputed' }).rentCents, 6000, 'the rent waits for the decision too');
});

test('odd cents go to the stylist and always add up', () => {
  for (const [serviceCents, pct] of [[3333, 33.33], [101, 50], [9999, 62.5], [1, 50]]) {
    const s = visitShare({ serviceCents, tipCents: 7, stripeFeeCents: 0, method: 'card', arrangement: { payType: 'commission', stylistPct: pct } });
    assert.equal(s.stylistCents + s.salonCents, serviceCents + 7);
  }
  assert.equal(visitShare({ serviceCents: 101, tipCents: 0, stripeFeeCents: 0, method: 'card', arrangement: half }).stylistCents, 51);
});

test('nothing is worked out from figures that cannot be right', () => {
  assert.throws(() => visitShare({ ...card, arrangement: null }), /pay/i);
  assert.throws(() => visitShare({ ...card, arrangement: half, tipCents: 1.5 }), TypeError);
  assert.throws(() => visitShare({ ...card, arrangement: half, stripeFeeCents: 12001 }), RangeError);
  assert.throws(() => visitShare({ ...card, arrangement: half, refundedCents: 12001 }), RangeError);
  assert.throws(() => visitShare({ ...card, method: 'cash', stripeFeeCents: 0, arrangement: half }), /kept/i);
});
