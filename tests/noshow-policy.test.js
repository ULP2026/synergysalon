import assert from 'node:assert/strict';
import test from 'node:test';

import {
  arrangementFrom, consentText, isLateCancel, noShowFlagOpen, paySettingsFrom, policyFor, policyFrom,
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

test('policyFor reads the tenant and respects the stylist list', () => {
  const tenant = { noshow_policy: { on: true, feeCents: 2500, windowHours: 24, graceMin: 20, stylists: ['zz-a'], version: 1 } };
  assert.equal(policyFor(tenant, 'zz-a').feeCents, 2500);
  assert.equal(policyFor(tenant, 'zz-b'), null);
  assert.equal(policyFor({}, 'zz-a'), null);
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
  assert.deepEqual(paySettingsFrom(null), { disputeFeePayer: 'salon', serviceFeePayer: 'stylist', refundFeePayer: 'stylist', rentCarryForward: true });
  assert.deepEqual(
    paySettingsFrom({ disputeFeePayer: 'platform', serviceFeePayer: 'salon', refundFeePayer: 'platform', rentCarryForward: false }),
    { disputeFeePayer: 'platform', serviceFeePayer: 'salon', refundFeePayer: 'platform', rentCarryForward: false },
  );
  assert.equal(paySettingsFrom({ disputeFeePayer: 'nobody', refundFeePayer: 'salon' }).disputeFeePayer, 'salon');
  assert.equal(paySettingsFrom({ refundFeePayer: 'salon' }).refundFeePayer, 'stylist');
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
