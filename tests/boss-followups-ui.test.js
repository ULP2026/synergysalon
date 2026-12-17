/**
 * Small console follow-ups from Boss's reviews (2026-12-15), read from and
 * run out of the console's source:
 *   - a fee refunded in full offers no Resend payout and says nothing waits;
 *   - a card saved on a visit has a Remove card button.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const html = readFileSync(new URL('../staff/index.html', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const fnSrc = (name) => {
  const at = html.search(new RegExp(`(?:async )?function ${name}\\(`));
  assert.ok(at >= 0, `${name} is in the page`);
  return html.slice(at, html.indexOf('\n}\n', at) + 2);
};
const constSrc = (name) => {
  const at = html.indexOf(`const ${name} = `);
  assert.ok(at >= 0, `${name} is in the page`);
  return html.slice(at, html.indexOf(';\n', at) + 1);
};
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

test('a fee refunded in full offers no Resend payout and says nothing is waiting', () => {
  const src = `${constSrc('FEE_WHY')}\n${constSrc('feeWhy')}\nconst FEE_BANK = 'bank';\n${constSrc('RESENDABLE')}\n${constSrc('feeRefunded')}\n${constSrc('feeWhyFor')}
    const feeBusy = new Set(); const feeRefund = null; const moneyCfg = { canEdit: true }; const feeRefundWaiting = () => null;\n${fnSrc('feeActs')}\nreturn { feeActs, feeWhyFor };`;
  const { feeActs, feeWhyFor } = new Function('esc', src)(esc);
  const fee = { id: 'f', status: 'succeeded', amountCents: 100, refundedCents: 0, error: 'payout_pending' };
  assert.ok(feeActs(fee).includes('Resend payout'));
  assert.ok(feeActs({ ...fee, refundedCents: 40 }).includes('Resend payout'), 'part refunded: the rest still waits');
  const back = { ...fee, status: 'refunded', refundedCents: 100 };
  assert.ok(!feeActs(back).includes('Resend payout'));
  assert.equal(feeWhyFor(back), '');
  assert.ok(feeWhyFor(fee).includes('waiting'));
  assert.ok(feeWhyFor({ ...back, error: 'charge_mismatch' }), 'what a person must look at is still said');
});

test('a card saved on a visit can be removed from the profile', () => {
  const block = fnSrc('pxVisitCardHtml');
  assert.ok(block.includes('data-visit-card-remove'));
  assert.ok(html.includes("closest('button[data-visit-card-remove]')"));
  const go = fnSrc('removeVisitCard');
  assert.ok(go.includes("op: 'removeVisitCard'") && go.includes('last4: vc.last4'));
  assert.ok(go.includes('confirm('), 'asks first');
});
