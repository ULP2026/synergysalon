/**
 * Item 3, part 2, in the console (staff/index.html) and on the client's page
 * (appointment.html): when the bank wants the client to confirm, the desk is
 * offered a link for the client to approve on their phone, then waits for it.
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
const HELP = `
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const ic = () => ''; const finMoney = (c) => '$' + (c / 100).toFixed(2);
  const holdUntilText = () => '3:45 PM'; const payWay = () => 'Visa 1234';`;
const CO = { ref: 'R1', serviceCents: 6000, email: 'm@example.com', cards: [{ card: 'client', brand: 'visa', last4: '1234' }], payments: [] };
const result = (pay) => new Function(`${HELP}
  const pay = ${JSON.stringify(pay)};
  const payCard = () => pay.co.cards.find((c) => c.card === pay.way);
  ${body('payResultHtml')}
  return payResultHtml();`)();

test('the bank asks: the desk is offered the link, and another way to pay', () => {
  const out = result({ co: CO, way: 'client', step: 'result', said: 'refused', payment: { status: 'requires_action', error: 'x' } });
  assert.match(out, /The bank wants the client to approve/);
  assert.match(out, /data-pay="link"[^>]*>Send the client a link to approve/);
  assert.match(out, /data-pay="retry"/);
});

test('a plain decline offers no link', () => {
  const out = result({ co: CO, way: 'client', step: 'result', said: 'refused', payment: { status: 'failed', error: 'Your card was declined.' } });
  assert.doesNotMatch(out, /data-pay="link"/);
  assert.match(out, /Your card was declined\./);
});

test('after sending, the desk waits: where it went, until when, check and cancel', () => {
  const out = result({ co: CO, way: 'client', step: 'result', said: 'link', payment: null,
    link: { id: 'L1', sentTo: 'sms', totalCents: 7200, expiresAt: '2026-12-14T20:45:00Z' } });
  assert.match(out, /Link sent to the client’s phone/);
  assert.match(out, /approve \$72\.00 on their own phone/);
  assert.match(out, /until 3:45 PM/);
  assert.match(out, /data-pay="link-check"/);
  assert.match(out, /data-pay="link-cancel"/);
  assert.doesNotMatch(out, /approve=|manage_token|tok-/, 'the desk never sees the link');
});

test('the client page approves through its own booking link, and loads Stripe.js only when the bank asks', () => {
  const page = readFileSync(new URL('../appointment.html', import.meta.url), 'utf8');
  assert.match(page, /id="pay"/);
  assert.match(page, /action: 'approve-pay', approve: approve/);
  assert.match(page, /action: 'approve-check', approve: approve/);
  assert.match(page, /handleNextAction\(\{ clientSecret: a\.clientSecret \}\)/);
  assert.match(page, /if \(approve\) loadPay\(\); else load\(\);/);
  assert.equal((page.match(/<script src="https:\/\/js\.stripe\.com/g) || []).length, 0, 'not on every visit to the page');
});
