/**
 * Payment on the ticket in the console (ticket payments), read from
 * staff/index.html: the ticket's Payment section and Checkout button, the
 * checkout window the client sees, the card on a client's profile, how a new
 * stylist is paid, and Payroll's balance. Pure functions are lifted out of
 * the page and run here; the windows themselves were driven in headless
 * Chrome against the local app.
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
  const ic = () => ''; const LOCALE = 'en-US'; const fmtWhen = () => 'Dec 4, 4:10 PM';
  const finMoney = (c) => '$' + (c / 100).toFixed(2);
  const cardLabel = (c) => c.brand + ' ' + c.last4;`;
const lift = (names, extra = '') => new Function(`${HELP}\n${extra}\n${names.map(body).join('\n')}\nreturn { ${names.join(', ')} };`)();

const STATUS = html.match(/const PAY_STATUS = \{[\s\S]*?\};/)?.[0] || '';
const PAID = { id: 'p1', method: 'card', keptBy: null, status: 'paid', card: { brand: 'Visa', last4: '4242' },
  serviceCents: 10000, tipCents: 2000, totalCents: 12000, refundedCents: 0, error: null, by: 'Kim', at: '2026-12-04T21:10:00Z', receiptSentAt: null };
const CO = { on: true, ref: 'R1', serviceCents: 10000, cards: [{ card: 'visit', brand: 'Visa', last4: '4242' }], canPay: true, why: null,
  methods: { card: { ok: true, why: null }, cash: { ok: true, why: null }, outside_card: { ok: true, why: null } },
  payment: null, payments: [], canRefund: true, canEditTicket: true, tipChoices: [{ pct: 15, cents: 1500 }, { pct: 20, cents: 2000 }, { pct: 25, cents: 2500 }] };

test('with checkout off the ticket says nothing new', () => {
  const { ticketMoney } = lift(['ticketMoney', 'paymentRow', 'payRefundPanel', 'payWay'], 'let tktPay = null; let payRefund = null; let payNote = null; let payBusy = false;');
  assert.equal(ticketMoney({ ref: 'R1' }), '');
  const off = lift(['ticketMoney', 'paymentRow', 'payRefundPanel', 'payWay'],
    'let tktPay = { on: false, ref: "R1" }; let payRefund = null; let payNote = null; let payBusy = false;');
  assert.equal(off.ticketMoney({ ref: 'R1' }), '');
});

test('the Payment section says what was paid, how, the tip, and who may refund it', () => {
  const at = (co) => lift(['ticketMoney', 'paymentRow', 'payRefundPanel', 'payWay'],
    `${STATUS} let tktPay = ${JSON.stringify(co)}; let payRefund = null; let payNote = null; let payBusy = false;`).ticketMoney({ ref: 'R1', status: 'booked' });
  assert.match(at(CO), /Not paid yet/);
  const paid = at({ ...CO, payment: PAID, payments: [PAID], canPay: false });
  for (const x of ['$120.00', '$100.00', '$20.00', 'Visa 4242', 'Paid', 'data-vp="refund"']) assert.ok(paid.includes(x), x);
  assert.doesNotMatch(at({ ...CO, payment: PAID, payments: [PAID], canRefund: false }), /data-vp="refund"/);
  const part = { ...PAID, refundedCents: 500 };
  assert.match(at({ ...CO, payment: part, payments: [part] }), /\$5\.00 refunded/);
  // Going through: no refund, only a look.
  const going = { ...PAID, status: 'charging' };
  const g = at({ ...CO, payment: going, payments: [going] });
  assert.match(g, /data-vp="check"/);
  assert.doesNotMatch(g, /data-vp="refund"/);
  // A refused try stays visible with why, and the visit is still unpaid.
  const no = at({ ...CO, payments: [{ ...PAID, status: 'failed', error: 'Your card was declined.' }] });
  assert.match(no, /Not paid yet/);
  assert.match(no, /Your card was declined\./);
  // Another visit's answer is never drawn on this ticket.
  assert.equal(at({ ...CO, ref: 'OTHER' }), '');
});

test('a paid ticket loses the buttons the server would refuse', () => {
  const p = body('paintTicket');
  assert.match(p, /cta\('checkout', 'Checkout'/);
  assert.match(p, /if \(!paid\) \{ mini\.push\(b\('no_show'/);
  assert.match(p, /canAdmin && !paid/);
  // A stylist prices their own ticket only while the server says it can be edited.
  assert.match(html, /const canPrice = [^;]*tktPay\?\.canEditTicket/);
});

test('the tip is worked out in whole cents, and choosing none is a choice', () => {
  const { tipCents } = lift(['dollarsToCents', 'tipCents']);
  assert.equal(tipCents(null, CO, ''), null, 'nothing chosen yet');
  assert.equal(tipCents('none', CO, ''), 0);
  assert.equal(tipCents('20', CO, ''), 2000);
  assert.equal(tipCents('other', CO, '7.5'), 750);
  assert.equal(tipCents('other', CO, ''), null);
  assert.ok(Number.isNaN(tipCents('other', CO, 'lots')));
});

test('what is sent is what the client was shown, with their yes', () => {
  const { payBody } = lift(['payBody']);
  const p = { co: CO, way: 'visit', requestId: 'u1', tip: 2000, keptBy: null };
  assert.deepEqual(payBody(p), { ref: 'R1', action: 'pay', requestId: 'u1', tipCents: 2000, totalCents: 12000,
    method: 'card', card: 'visit', last4: '4242', authorized: true });
  assert.deepEqual(payBody({ ...p, way: 'cash', keptBy: 'stylist' }),
    { ref: 'R1', action: 'pay', requestId: 'u1', tipCents: 2000, totalCents: 12000, method: 'cash', keptBy: 'stylist' });
  assert.deepEqual(payBody({ ...p, way: 'outside_card', keptBy: 'salon' }).method, 'outside_card');
});

test('an answer that never came is asked for again with the same request, never a new one', () => {
  const send = body('sendPay');
  assert.match(send, /payBody\(pay\)/);
  assert.match(send, /'lost'/);
  // A new request id is made only when the client is shown a fresh total.
  assert.match(body('showClient'), /crypto\.randomUUID\(\)/);
  assert.doesNotMatch(send, /randomUUID/);
  for (const code of ['TOTAL_CHANGED', 'CARD_CHANGED']) assert.ok(send.includes(code), code);
});

test('the client cannot close the checkout by accident while it is theirs', () => {
  assert.match(body('payLocked'), /client|busy/);
  assert.match(html, /\$\('payDlg'\)\.addEventListener\('cancel', [\s\S]{0,200}payLocked\(\)[\s\S]{0,120}stopImmediatePropagation/);
});
