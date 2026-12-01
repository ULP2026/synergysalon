import assert from 'node:assert/strict';
import test from 'node:test';

import {
  arrangementFrom, consentText, isLateCancel, noShowAfterMin, noShowFlagOpen, paySettingsFrom, paySettingsPatch, policyFor, policyFrom,
  policyPatch, storedPolicyFrom,
} from '../api/_lib/noshow-policy.js';

test('policyFrom: off, no fee and bad values are no policy', () => {
  assert.equal(policyFrom(null), null);
  assert.equal(policyFrom({ on: false, feeCents: 2500 }), null);
  assert.equal(policyFrom({ on: true, feeCents: 0, windowHours: 24 }), null);
  assert.equal(policyFrom({ on: true }), null);
  assert.equal(policyFrom({ on: true, feeCents: 100001 }), null);
  assert.equal(policyFrom({ on: true, feeCents: 2500, windowHours: 0 }), null);
  assert.equal(policyFrom({ on: true, feeCents: 2500, windowHours: 169 }), null);
  assert.equal(policyFrom({ on: true, feeCents: 2500, graceMin: 241 }), null);
});

test('policyFrom: the window defaults to 24 hours and a valid policy keeps its values', () => {
  assert.equal(policyFrom({ on: true, feeCents: 2500 }).windowHours, 24);
  const p = policyFrom({ on: true, feeCents: 10000, windowHours: 48, graceMin: 30, stylists: ['zz-a'], version: 3 });
  assert.deepEqual(p, { on: true, feeCents: 10000, windowHours: 48, graceMin: 30, stylists: ['zz-a'], version: 3 });
  assert.equal(policyFrom({ on: true, feeCents: 2500 }).stylists, null);
});

const ON_25 = { on: true, feeCents: 2500, windowHours: 24, graceMin: 20, stylists: null, version: 1 };

test('policyFor reads the tenant and respects the stylist list', () => {
  const tenant = { noshow_policy: { ...ON_25, stylists: ['zz-a'] }, noshow_chairs: { 'zz-a': { login: true }, 'zz-b': { login: true } } };
  assert.equal(policyFor(tenant, 'zz-a').feeCents, 2500);
  assert.equal(policyFor(tenant, 'zz-b'), null);
  assert.equal(policyFor({ noshow_policy: null, noshow_chairs: {} }, 'zz-a'), null);
});

// Luis, 2026-12-01: each stylist sets their own fee; the salon's is for
// anyone who has not.
test("policyFor charges the stylist's own fee, else the salon's", () => {
  const tenant = { noshow_policy: ON_25, noshow_chairs: { 'zz-a': { fee: 4000, login: true }, 'zz-b': { fee: null, login: true } } };
  assert.equal(policyFor(tenant, 'zz-a').feeCents, 4000);
  assert.equal(policyFor(tenant, 'zz-b').feeCents, 2500);
  assert.match(consentText(policyFor(tenant, 'zz-a'), 'Synergy Salon'), /charges \$40 if you miss/);
});

// Luis via Chief, 2026-12-01: no fee for a stylist until they have a login,
// and no owner workaround.
test('policyFor covers no chair without a login, whatever the stylist list says', () => {
  const tenant = { noshow_policy: ON_25, noshow_chairs: { 'zz-a': { fee: 4000, login: false } } };
  assert.equal(policyFor(tenant, 'zz-a'), null);
  assert.equal(policyFor(tenant, 'zz-unknown'), null);
});

test('policyFor fails loud on a tenant loaded without its chairs', () => {
  assert.throws(() => policyFor({ noshow_policy: ON_25 }, 'zz-a'), /noshow_chairs/);
});

test('policyFor fails loud on a tenant loaded without its policy', () => {
  // A tenant row read without the column would otherwise look like "policy
  // off" and book without the card the salon asked for.
  assert.throws(() => policyFor({}, 'zz-a'), /noshow_policy/);
  assert.throws(() => policyFor(null, 'zz-a'), /noshow_policy/);
});

const STORED = { on: true, feeCents: 2500, windowHours: 48, graceMin: 30, stylists: ['zz-a'], version: 3 };

test('policyPatch: switching off keeps the fee, the rest and the version', () => {
  assert.deepEqual(policyPatch({ on: false }, STORED).policy, { ...STORED, on: false });
});

test('policyPatch: a fee-only edit keeps stylists, window and grace, and bumps the version', () => {
  assert.deepEqual(policyPatch({ feeCents: 3000 }, STORED).policy, { ...STORED, feeCents: 3000, version: 4 });
});

test('policyPatch: never saved starts from the empty policy', () => {
  assert.deepEqual(policyPatch({ feeCents: 2500 }, null).policy,
    { on: false, feeCents: 2500, windowHours: 24, graceMin: 20, stylists: null, version: 1 });
  assert.deepEqual(policyPatch({ stylists: null }, STORED).policy, { ...STORED, stylists: null });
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

test('the fee is at least 50 cents, the smallest Stripe charges', () => {
  assert.match(storedPolicyFrom({ on: false, feeCents: 49 }).error, /at least \$0\.50/);
  assert.equal(storedPolicyFrom({ on: true, feeCents: 50 }).policy.feeCents, 50);
  assert.equal(policyFrom({ on: true, feeCents: 49, windowHours: 24 }), null, 'a stored fee below it is no policy');
  assert.equal(policyFrom({ on: true, feeCents: 50, windowHours: 24 }).feeCents, 50);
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
