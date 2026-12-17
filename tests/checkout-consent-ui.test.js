/**
 * Item 3 in the console (staff/index.html): the client signs under the words
 * before a saved card can pay, the signature goes with the payment, and the
 * ticket shows that the client signed. Pure functions are lifted out of the
 * page, as in ticket-pay-ui.test.js.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { consentLine } from '../api/_lib/visit-pay.js';

const html = readFileSync(new URL('../staff/index.html', import.meta.url), 'utf8');
const body = (name) => {
  const at = html.search(new RegExp(`(?:async )?function ${name}\\(`));
  assert.ok(at >= 0, `${name} is in the page`);
  const rest = html.slice(at);
  return rest.slice(0, rest.search(/\r?\n\}\r?\n/) + 3);
};
const BRANDS = html.match(/const CARD_BRANDS = \{[\s\S]*?\};/)?.[0] || '';
const STATUS = html.match(/const PAY_STATUS = \{[\s\S]*?\};/)?.[0] || '';
const HELP = `
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const ic = () => ''; const LOCALE = 'en-US'; const fmtWhen = () => 'Dec 14, 10:42 AM';
  const finMoney = (c) => '$' + (c / 100).toFixed(2);
  ${BRANDS}
  const cardLabel = (c) => c.brand + ' ' + c.last4;
  const me = { salon: { name: 'Synergy Salon' } };
  const firstName = (n) => String(n || '').split(' ')[0];`;
const lift = (names, extra = '') => new Function(`${HELP}\n${extra}\n${names.map(body).join('\n')}\nreturn { ${names.join(', ')} };`)();

const SIG = 'data:image/png;base64,iVBORw0KGgo=';
const CO = { on: true, ref: 'R1', salon: 'Synergy Salon', client: 'Maria Lopez', stylist: 'Dina', serviceCents: 6000,
  lines: [{ name: 'Haircut', priceCents: 6000 }], cards: [{ card: 'client', brand: 'visa', last4: '1234' }], canPay: true, why: null,
  methods: { card: { ok: true, why: null }, cash: { ok: true, why: null }, outside_card: { ok: true, why: null } },
  payment: null, payments: [], canRefund: true, canEditTicket: true, tipChoices: [{ pct: 20, cents: 1200 }] };

test('the client screen says the same words the server stores', () => {
  const { consentWords } = lift(['consentWords']);
  for (const [brand, last4, cents] of [['visa', '1234', 7200], ['mastercard', '5454', 50], ['amex', '0005', 123456], ['', '9999', 1000]]) {
    assert.equal(consentWords('Synergy Salon', cents, { brand, last4 }), consentLine({ salon: 'Synergy Salon', totalCents: cents, brand, last4 }));
  }
});

test('Pay with a saved card waits for the signature, and the words are on the screen', () => {
  const page = (sig) => lift(['payClientHtml', 'payLinesHtml', 'tipCents', 'consentWords'],
    `const pay = { co: ${JSON.stringify(CO)}, way: 'client', pick: '20', other: '', note: null, sig: ${JSON.stringify(sig)} };
     const payCard = () => pay.co.cards.find((c) => c.card === pay.way);`).payClientHtml();
  const unsigned = page(null);
  assert.match(unsigned, /I agree to pay \$72\.00 to Synergy Salon today with my Visa ending 1234 for this visit\./);
  assert.match(unsigned, /<canvas[^>]*id="paySig"/);
  assert.match(unsigned, /data-pay="pay"[^>]*disabled/);
  assert.match(unsigned, /Sign above/);
  const signed = page(SIG);
  assert.doesNotMatch(signed, /data-pay="pay"[^>]*disabled/);
  assert.match(signed, /data-pay="sig-clear"/);
});

test('cash and outside-card are not signed for', () => {
  const html2 = lift(['payClientHtml', 'payLinesHtml', 'tipCents', 'consentWords'],
    `const pay = { co: ${JSON.stringify(CO)}, way: 'cash', pick: '20', other: '', note: null, sig: null };
     const payCard = () => pay.co.cards.find((c) => c.card === pay.way);`).payClientHtml();
  assert.doesNotMatch(html2, /paySig|I agree to pay/);
  assert.doesNotMatch(html2, /data-take[^>]*disabled|data-pay="take"[^>]*disabled/);
});

test('the signature goes with a card payment, with the total it was signed for, never with cash', () => {
  const { payBody } = lift(['payBody']);
  const p = { co: CO, way: 'client', requestId: 'u1', tip: 1200, keptBy: null, sig: SIG, sigCents: 7200 };
  assert.deepEqual(payBody(p), { ref: 'R1', action: 'pay', requestId: 'u1', tipCents: 1200, totalCents: 7200,
    method: 'card', card: 'client', last4: '1234', authorized: true, consent: { signature: SIG, cents: 7200 } });
  // The total is read when the stroke ends, from the tip on the screen then.
  assert.match(body('wirePaySig'), /pay\.sig = cv\.toDataURL\('image\/png'\);[\s\S]{0,200}pay\.sigCents = Number\.isInteger\(t\) \? pay\.co\.serviceCents \+ t : null;/);
  assert.equal(payBody({ ...p, way: 'cash', keptBy: 'salon' }).consent, undefined);
});

test('a new total or a new screen asks for the signature again', () => {
  assert.match(body('showClient'), /pay\.sig = null/);
  // The tip changes the amount in the words, so choosing one clears it.
  const click = html.slice(html.indexOf("$('payIn').addEventListener('click'"), html.indexOf("$('payIn').addEventListener('change'"));
  assert.match(click, /if \(tip\) \{ pay\.pick = tip\.dataset\.tip; pay\.sig = null;/);
  assert.match(click, /act === 'sig-clear'/);
  const input = html.slice(html.indexOf("$('payIn').addEventListener('input'"), html.indexOf("// Before the listeners every dialog gets"));
  assert.match(input, /pay\.sig = null/);
});

test('the ticket shows that the client signed, with the signature', () => {
  const row = (consent) => lift(['paymentRow', 'vpRefundPanel', 'vpRefundState', 'payWay'],
    `${STATUS} let vpRefund = null; let vpNote = null; let vpBusy = false;`).paymentRow({
    id: 'p1', method: 'card', keptBy: null, status: 'paid', card: { brand: 'visa', last4: '1234' }, serviceCents: 6000, tipCents: 1200,
    totalCents: 7200, refundedCents: 0, error: null, by: 'Kim', at: '2026-12-14T15:42:00Z', receiptSentAt: null, consent,
  }, true);
  const signed = row({ via: 'signature', at: '2026-12-14T15:42:00Z', text: 'I agree to pay $72.00 to Synergy Salon today with my Visa ending 1234 for this visit.', signature: SIG });
  assert.match(signed, /Signed by the client/);
  assert.ok(signed.includes(`<img class="vp-sig" src="${SIG}"`));
  assert.match(signed, /I agree to pay \$72\.00/);
  assert.doesNotMatch(row(null), /Signed by the client|vp-sig/);
  // Only a picture the server would have stored is drawn.
  assert.doesNotMatch(row({ via: 'signature', at: null, text: 'x', signature: 'javascript:alert(1)' }), /<img class="vp-sig"/);
});
