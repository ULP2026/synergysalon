import assert from 'node:assert/strict';
import test from 'node:test';

import {
  agreedFrom, arrangementFrom, consentText, firstAvailableText, isLateCancel, noShowAfterMin, noShowFlagOpen, paySettingsFrom, paySettingsPatch, policyFor, policyFrom,
  policyPatch, storedPolicyFrom, stylistPolicyPatch,
} from '../api/_lib/noshow-policy.js';

test('policyFrom: off and bad values are no policy; a salon fee is not needed', () => {
  assert.equal(policyFrom(null), null);
  assert.equal(policyFrom({ on: false }), null);
  assert.equal(policyFrom({ on: true, windowHours: 0 }), null);
  assert.equal(policyFrom({ on: true, windowHours: 169 }), null);
  assert.equal(policyFrom({ on: true, graceMin: 241 }), null);
  // Luis via Chief, 2026-12-02: no salon-wide fee, so "on" needs none.
  assert.ok(policyFrom({ on: true }));
});

test('policyFrom: the window defaults to 24 hours and the policy carries no fee of its own', () => {
  assert.equal(policyFrom({ on: true }).windowHours, 24);
  const p = policyFrom({ on: true, feeCents: 10000, windowHours: 48, graceMin: 30, stylists: ['zz-a'], version: 3 });
  assert.deepEqual(p, { on: true, windowHours: 48, graceMin: 30, stylists: ['zz-a'], version: 3 });
  assert.equal(policyFrom({ on: true }).stylists, null);
});

const ON = { on: true, windowHours: 24, graceMin: 20, stylists: null, version: 1 };

// What a guest agreed to is kept on their booking with its fee; the salon's
// policy has none any more, but the booking's must keep it.
test('agreedFrom keeps the fee a booking agreed to, and is null without one', () => {
  assert.deepEqual(agreedFrom({ on: false, feeCents: 4000, windowHours: 48, graceMin: 30, stylists: null, version: 2, consent: 'x' }),
    { on: true, feeCents: 4000, windowHours: 48, graceMin: 30, stylists: null, version: 2 });
  assert.equal(agreedFrom({ windowHours: 24 }), null, 'no fee, nothing to charge');
  assert.equal(agreedFrom({ feeCents: 49 }), null);
  assert.equal(agreedFrom(null), null);
});

test('policyFor reads the tenant and respects the stylist list', () => {
  const tenant = { noshow_policy: { ...ON, stylists: ['zz-a'] }, noshow_chairs: { 'zz-a': { fee: 2500, login: true }, 'zz-b': { fee: 2500, login: true } } };
  assert.equal(policyFor(tenant, 'zz-a').feeCents, 2500);
  assert.equal(policyFor(tenant, 'zz-b'), null);
  assert.equal(policyFor({ noshow_policy: null, noshow_chairs: {} }, 'zz-a'), null);
});

// Luis via Chief, 2026-12-11: each stylist has their own on/off, window and
// grace (stylists.noshow, 074); the salon policy is only for a chair with none.
test("policyFor reads a stylist's own policy before the salon's", () => {
  const tenant = {
    noshow_policy: { ...ON, on: false },
    noshow_chairs: {
      'zz-a': { fee: 2500, login: true, own: { on: true, windowHours: 48, graceMin: 10, version: 3 } },
      'zz-b': { fee: 2500, login: true, own: { on: false, windowHours: 24, graceMin: 20, version: 1 } },
      'zz-c': { fee: 2500, login: true, own: null },
      'zz-d': { fee: 2500, login: false, own: { on: true, windowHours: 24, graceMin: 20, version: 1 } },
    },
  };
  const a = policyFor(tenant, 'zz-a');
  assert.equal(a.windowHours, 48);
  assert.equal(a.graceMin, 10);
  assert.equal(a.version, 3);
  assert.equal(a.feeCents, 2500);
  assert.equal(policyFor(tenant, 'zz-b'), null, 'their own off');
  assert.equal(policyFor(tenant, 'zz-c'), null, 'none of their own: the salon policy, which is off');
  assert.equal(policyFor(tenant, 'zz-d'), null, 'no login: never covered');
  // A salon stylist list never reaches a chair with its own policy.
  const listed = { ...tenant, noshow_policy: { ...ON, stylists: ['zz-x'] } };
  assert.equal(policyFor(listed, 'zz-a').windowHours, 48);
});

test('stylistPolicyPatch: on, window and grace only; a changed window is a new version', () => {
  const prev = { on: false, windowHours: 24, graceMin: 20, version: 2 };
  assert.deepEqual(stylistPolicyPatch({ on: true }, prev).policy, { on: true, windowHours: 24, graceMin: 20, version: 2 });
  assert.equal(stylistPolicyPatch({ windowHours: 48 }, prev).policy.version, 3);
  assert.equal(stylistPolicyPatch({ on: true }, null).policy.version, 1);
  assert.ok(stylistPolicyPatch({ fee: 30 }, prev).error);
  assert.ok(stylistPolicyPatch({ stylists: ['x'] }, prev).error);
  assert.ok(stylistPolicyPatch({ on: 'yes' }, prev).error);
  assert.ok(stylistPolicyPatch({ windowHours: 0 }, prev).error);
});

// Luis via Chief, 2026-12-02: each stylist sets their own fee, $0 or none
// included, and no salon-wide fee forces a charge.
test("policyFor charges the stylist's own fee, and covers nobody without one", () => {
  const tenant = { noshow_policy: { ...ON, feeCents: 2500 }, noshow_chairs: {
    'zz-a': { fee: 4000, login: true }, 'zz-b': { fee: null, login: true }, 'zz-c': { fee: 0, login: true },
  } };
  assert.equal(policyFor(tenant, 'zz-a').feeCents, 4000);
  assert.equal(policyFor(tenant, 'zz-b'), null, 'no fee of their own: no card, never a salon fee');
  assert.equal(policyFor(tenant, 'zz-c'), null, '$0: no card');
  assert.match(consentText(policyFor(tenant, 'zz-a'), 'Synergy Salon'), /charges \$40 if you miss/);
});

// Luis via Chief, 2026-12-01: no fee for a stylist until they have a login,
// and no owner workaround.
test('policyFor covers no chair without a login, whatever the stylist list says', () => {
  const tenant = { noshow_policy: ON, noshow_chairs: { 'zz-a': { fee: 4000, login: false } } };
  assert.equal(policyFor(tenant, 'zz-a'), null);
  assert.equal(policyFor(tenant, 'zz-unknown'), null);
});

test('policyFor fails loud on a tenant loaded without its chairs', () => {
  assert.throws(() => policyFor({ noshow_policy: ON }, 'zz-a'), /noshow_chairs/);
});

test('policyFor fails loud on a tenant loaded without its policy', () => {
  // A tenant row read without the column would otherwise look like "policy
  // off" and book without the card the salon asked for.
  assert.throws(() => policyFor({}, 'zz-a'), /noshow_policy/);
  assert.throws(() => policyFor(null, 'zz-a'), /noshow_policy/);
});

const STORED = { on: true, windowHours: 48, graceMin: 30, stylists: ['zz-a'], version: 3 };

test('policyPatch: switching off keeps the rest and the version', () => {
  assert.deepEqual(policyPatch({ on: false }, STORED).policy, { ...STORED, on: false });
});

test('policyPatch: a window edit keeps stylists and grace, and bumps the version', () => {
  assert.deepEqual(policyPatch({ windowHours: 12 }, STORED).policy, { ...STORED, windowHours: 12, version: 4 });
});

test('policyPatch: never saved starts from the empty policy, and switches on with no fee', () => {
  assert.deepEqual(policyPatch({ on: true }, null).policy,
    { on: true, windowHours: 24, graceMin: 20, stylists: null, version: 1 });
  assert.deepEqual(policyPatch({ stylists: null }, STORED).policy, { ...STORED, stylists: null });
});

test('policyPatch: a salon fee is refused, and an old stored one is dropped', () => {
  assert.match(policyPatch({ feeCents: 3000 }, STORED).error, /feeCents/);
  assert.deepEqual(policyPatch({ on: false }, { ...STORED, feeCents: 2500 }).policy, { ...STORED, on: false });
});

test('policyPatch: a bad shape is an error, never a reset', () => {
  for (const bad of [null, 'off', [], 5]) assert.ok(policyPatch(bad, STORED).error, JSON.stringify(bad));
  assert.match(policyPatch({ fee: 3000 }, STORED).error, /fee/);
  // Echoing the version back from the GET is harmless; it is worked out here.
  assert.equal(policyPatch({ ...STORED, version: 99 }, STORED).policy.version, 3);
});

test('storedPolicyFrom: stylists must be a list of slugs or null', () => {
  assert.match(storedPolicyFrom({ stylists: 'zz-a' }).error, /stylists/i);
  assert.match(storedPolicyFrom({ stylists: { a: 1 } }).error, /stylists/i);
  assert.match(storedPolicyFrom({ stylists: [5] }).error, /stylists/i);
  assert.match(storedPolicyFrom({ stylists: [''] }).error, /stylists/i);
  assert.deepEqual(storedPolicyFrom({ stylists: [' zz-a', 'zz-a'] }).policy.stylists, ['zz-a']);
  assert.deepEqual(storedPolicyFrom({ stylists: [] }).policy.stylists, []);
});

test('consentText is the exact copy', () => {
  assert.equal(
    consentText({ feeCents: 2500, windowHours: 24 }, 'ZZ Salon'),
    'To book, save a card. It is not charged now. ZZ Salon charges $25 if you miss your appointment or cancel less than 24 hours before it.',
  );
  assert.match(consentText({ feeCents: 2550, windowHours: 48 }, 'ZZ Salon'), /charges \$25\.50 if .* less than 48 hours/);
});

test('firstAvailableText names no amount: the stylist is not known yet', () => {
  assert.equal(
    firstAvailableText({ windowHours: 24 }, 'ZZ Salon'),
    "To book, save a card. It is not charged now. ZZ Salon charges your stylist's no-show fee if you miss your appointment or cancel less than 24 hours before it. You see the amount before you save the card.",
  );
});

test('isLateCancel and noShowFlagOpen', () => {
  const start = new Date('2026-12-01T15:00:00Z');
  const policy = { windowHours: 24, graceMin: 20 };
  assert.equal(isLateCancel(start, new Date(start.getTime() - (24 * 60 - 1) * 60000), policy), true);
  assert.equal(isLateCancel(start, new Date(start.getTime() - 24 * 60 * 60000), policy), false);
  assert.equal(noShowFlagOpen(start, new Date(start.getTime() + 19 * 60000), policy), false);
  assert.equal(noShowFlagOpen(start, new Date(start.getTime() + 20 * 60000), policy), true);
});

test('paySettingsFrom defaults and falls back on bad values', () => {
  assert.deepEqual(paySettingsFrom(null), { disputeFeePayer: 'salon', rentCarryForward: true });
  assert.deepEqual(
    paySettingsFrom({ disputeFeePayer: 'platform', rentCarryForward: false }),
    { disputeFeePayer: 'platform', rentCarryForward: false },
  );
  assert.equal(paySettingsFrom({ disputeFeePayer: 'nobody' }).disputeFeePayer, 'salon');
  // Decided, not configurable: a stored value for either is ignored.
  assert.deepEqual(paySettingsFrom({ serviceFeePayer: 'salon', refundFeePayer: 'platform' }), { disputeFeePayer: 'salon', rentCarryForward: true });
});

test('paySettingsPatch refuses what it does not know instead of resetting it', () => {
  assert.deepEqual(paySettingsPatch({ disputeFeePayer: 'platform' }).patch, { disputeFeePayer: 'platform' });
  assert.deepEqual(paySettingsPatch({ rentCarryForward: false }).patch, { rentCarryForward: false });
  assert.match(paySettingsPatch({ refundFeePayer: 'platform' }).error, /Unknown pay setting: refundFeePayer/);
  assert.match(paySettingsPatch({ disputeFeePayer: 'Salon' }).error, /dispute/i);
  assert.match(paySettingsPatch({ serviceFeePayer: 'salon' }).error, /Unknown pay setting: serviceFeePayer/);
  assert.match(paySettingsPatch({ rentCarryForward: 'yes' }).error, /carry/i);
  assert.match(paySettingsPatch({ rentCarry: true }).error, /rentCarry/);
  for (const bad of [null, 'x', [], 3]) assert.ok(paySettingsPatch(bad).error, JSON.stringify(bad));
});

test('arrangementFrom', () => {
  assert.deepEqual(arrangementFrom({ payType: 'commission', stylistPct: 60 }), { payType: 'commission', stylistPct: 60 });
  assert.deepEqual(arrangementFrom({ payType: 'commission', stylistPct: '62.5' }), { payType: 'commission', stylistPct: 62.5 });
  assert.equal(arrangementFrom({ payType: 'commission', stylistPct: 101 }), null);
  assert.equal(arrangementFrom({ payType: 'commission', stylistPct: 60.123 }), null);
  assert.equal(arrangementFrom({ payType: 'commission' }), null);
  assert.deepEqual(
    arrangementFrom({ payType: 'booth_renter', rentCents: 20000, rentPeriod: 'week', rentStartsOn: '2026-12-01' }),
    { payType: 'booth_renter', rentCents: 20000, rentPeriod: 'week', rentStartsOn: '2026-12-01' },
  );
  assert.equal(arrangementFrom({ payType: 'booth_renter', rentCents: 20000, rentPeriod: 'day', rentStartsOn: '2026-12-01' }), null);
  assert.equal(arrangementFrom({ payType: 'booth_renter', rentCents: 200.5, rentPeriod: 'week', rentStartsOn: '2026-12-01' }), null);
  assert.equal(arrangementFrom({ payType: 'booth_renter', rentCents: 20000, rentPeriod: 'week', rentStartsOn: '2026-02-30' }), null);
  assert.equal(arrangementFrom({ payType: 'other' }), null);
  assert.equal(arrangementFrom(null), null);
});

test("a stylist's fee is at least 50 cents, the smallest Stripe charges", () => {
  const chairs = (fee) => ({ noshow_policy: ON, noshow_chairs: { 'zz-a': { fee, login: true } } });
  assert.equal(policyFor(chairs(49), 'zz-a'), null, 'a stored fee below it covers nobody');
  assert.equal(policyFor(chairs(50), 'zz-a').feeCents, 50);
});

// Luis, 2026-12-01: after the grace minutes with no check-in, "Hey, is this
// a no-show?". The policy's grace when it has one, else 20.
test('noShowAfterMin is the policy grace minutes, else 20', () => {
  assert.equal(noShowAfterMin(null), 20);
  assert.equal(noShowAfterMin({ on: false, graceMin: 30 }), 30, 'said whether or not fees are on');
  assert.equal(noShowAfterMin({ graceMin: 0 }), 0);
  assert.equal(noShowAfterMin({ graceMin: 'x' }), 20);
  assert.equal(noShowAfterMin({ graceMin: 999 }), 20);
});
