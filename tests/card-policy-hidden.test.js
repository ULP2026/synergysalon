/**
 * A stylist hidden from online booking (ONLINE_HIDDEN_STYLISTS) is left out
 * of the website's card policy too (2026-12-11, after Sydaria was hidden
 * again): /api/services listed her under salon.cardPolicy.stylists though
 * no service offered her, and a covered stylist nobody can book still
 * decided the "first available" wording.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { ONLINE_HIDDEN_STYLISTS } from '../api/_lib/config.js';
import { cardPolicyOf } from '../api/services.js';

const own = (windowHours) => ({ on: true, windowHours, graceMin: 20, version: 1 });

test('the card policy leaves out a stylist hidden from online booking', () => {
  const list = (ONLINE_HIDDEN_STYLISTS['zz-card'] ??= []);
  list.push('zz-hidden');
  try {
    const tenant = {
      slug: 'zz-card', name: 'ZZ Salon', noshow_policy: null,
      noshow_chairs: {
        'zz-shown': { fee: 2500, login: true, own: own(24) },
        'zz-hidden': { fee: 2500, login: true, own: own(48) },
      },
    };
    const p = cardPolicyOf(tenant);
    assert.deepEqual(p.stylists, ['zz-shown']);
    assert.deepEqual(Object.keys(p.consentBy), ['zz-shown']);
    // Only the shown stylist's window decides "first available".
    assert.match(p.consentText, /24/);

    // Nobody shown is covered: no card is asked for online.
    delete tenant.noshow_chairs['zz-shown'];
    assert.equal(cardPolicyOf(tenant), null);
  } finally {
    delete ONLINE_HIDDEN_STYLISTS['zz-card'];
  }
});
