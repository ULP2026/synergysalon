/**
 * The cash-out window and the $1 first cash out (Chief, 2026-12-07): the
 * console offers no more than the server will pay, says why, and the old
 * booked-value summary ("Earned from N completed services") is gone, since
 * Payroll always reads the ledger now. The server refuses anyway
 * (payroll-payable.integration.test.js); this is what the stylist sees.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const html = readFileSync(new URL('../staff/index.html', import.meta.url), 'utf8');
const body = (name) => {
  const at = html.search(new RegExp(`(?:async )?function ${name}\\(`));
  assert.ok(at >= 0, `${name} is in the page`);
  const rest = html.slice(at);
  return rest.slice(0, rest.search(/\r?\n\}\r?\n/) + 3);
};

test('the most that can be cashed out now is the balance, or the first cash out cap', () => {
  const cashRoom = new Function(`${body('cashRoom')}; return cashRoom;`)();
  assert.equal(cashRoom({ availableCents: 6780, capCents: 100 }), 100);
  assert.equal(cashRoom({ availableCents: 6780, capCents: null }), 6780);
  assert.equal(cashRoom({ availableCents: 50, capCents: 100 }), 50);
  assert.equal(cashRoom({ availableCents: 6780, capCents: 0 }), 0, 'the first is still on its way');
  assert.equal(cashRoom({ availableCents: 6780 }), 6780, 'an answer without a cap is not capped');
});

test('Cash Me Out, Partial Cashout and its quick amounts all use it', () => {
  assert.match(body('openCashOut'), /cashRoom\(b\)/);
  assert.match(body('openPartial'), /cashRoom\(payroll\.balance\)/);
  const handlers = html.slice(html.indexOf("$('cashPartQuick').onclick"), html.indexOf('// My services, pricing & hours'));
  assert.equal((handlers.match(/cashRoom\(payroll\.balance\)/g) || []).length, 2, 'quick amounts and the form');
  assert.doesNotMatch(handlers, /const max = payroll\.balance\.availableCents/);
});

test('the window says why the first cash out is $1, and when it is still on its way', () => {
  const open = body('openCashOut');
  assert.match(open, /first cash out is \$1\.00/i);
  assert.match(open, /still on its way/);
  assert.match(html, /Your first cash out can be \$1\.00 at most/);
});

test('the booked-value summary is gone: Payroll always reads the ledger', () => {
  assert.ok(!html.includes('Earned from ${n} completed service'), 'no "Earned from N completed services"');
  assert.match(body('cashSummary'), /ledgerSummary\(b, e\)/);
});
