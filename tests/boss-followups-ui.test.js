/**
 * Small console follow-ups from Boss's reviews (2026-12-15), read from and
 * run out of the console's source:
 *   - another stylist's busy time is a plain block in Month and Week, not a
 *     button, and its processing says nothing of whose or what;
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

test("another stylist's busy time is a plain block in Month and Week", () => {
  const { busyChip, procSays } = new Function('esc', 'exactClock', 'salonMinutes',
    `${fnSrc('busyChip')}\n${fnSrc('procSays')}\nreturn { busyChip, procSays };`)(
    esc, (m) => `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`, () => 600);
  const a = { busyOnly: true, guestName: 'Booked', service: '', stylist: 'Dina Lara', startsAt: 'x', durationMin: 60, ref: null };
  const out = busyChip(a, { time: '<i>10:00</i>' });
  assert.match(out, /^<div class="cal-ev cal-other/);
  assert.ok(!out.includes('<button') && !out.includes('data-ref') && !out.includes('cal-mv'));
  assert.ok(out.includes('title="Booked · 10:00 to 11:00 with Dina Lara"'));
  const p = { s: 630, e: 660 };
  assert.equal(procSays(a, p), 'Processing, 10:30 to 11:00: Dina Lara is free.');
  assert.equal(procSays({ guestName: 'Ann', stylist: 'Dina Lara' }, p), "Ann's color processing, 10:30 to 11:00: Dina Lara is free.");
  // Every chip of Month, Week's list and Week's grid asks first.
  assert.equal((fnSrc('renderMonth').match(/if \(a\.busyOnly\) return busyChip\(/g) || []).length, 1);
  assert.equal((fnSrc('renderWeek').match(/if \(a\.busyOnly\) return busyChip\(/g) || []).length, 2, 'whole visits and parts');
  assert.equal((fnSrc('renderWeekGrid').match(/if \(a\.busyOnly\) return busyChip\(/g) || []).length, 1);
  assert.ok(!html.includes("guestName}'s color processing, ${exactClock(p.s)} to ${exactClock(p.e)}. "), 'the old words are gone');
  // A press on one says why, and opens no booking on that day.
  const click = html.slice(html.indexOf("$('calendar').onclick = "));
  const other = click.indexOf(".closest('.cal-other')");
  assert.ok(other > 0 && other < click.indexOf(".closest('[data-add]')"));
});

test('a fee refunded in full offers no Resend payout and says nothing is waiting', () => {
  const src = `${constSrc('FEE_WHY')}\n${constSrc('feeWhy')}\nconst FEE_BANK = 'bank';\n${constSrc('RESENDABLE')}\n${constSrc('feeRefunded')}\n${constSrc('feeWhyFor')}
    const feeBusy = new Set(); const feeRefund = null; const moneyCfg = { canEdit: true };\n${fnSrc('feeActs')}\nreturn { feeActs, feeWhyFor };`;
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
