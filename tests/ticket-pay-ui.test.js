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
  const { ticketMoney } = lift(['ticketMoney', 'paymentRow', 'vpRefundPanel', 'vpRefundState', 'payWay'], 'let tktPay = null; let vpRefund = null; let vpNote = null; let vpBusy = false;');
  assert.equal(ticketMoney({ ref: 'R1' }), '');
  const off = lift(['ticketMoney', 'paymentRow', 'vpRefundPanel', 'vpRefundState', 'payWay'],
    'let tktPay = { on: false, ref: "R1" }; let vpRefund = null; let vpNote = null; let vpBusy = false;');
  assert.equal(off.ticketMoney({ ref: 'R1' }), '');
});

test('the Payment section says what was paid, how, the tip, and who may refund it', () => {
  const at = (co) => lift(['ticketMoney', 'paymentRow', 'vpRefundPanel', 'vpRefundState', 'payWay'],
    `${STATUS} let tktPay = ${JSON.stringify(co)}; let vpRefund = null; let vpNote = null; let vpBusy = false;`).ticketMoney({ ref: 'R1', status: 'booked' });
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
  // No Delete Ticket at all since 2026-12-12 (Sydaria's list, RJ), paid or not.
  assert.ok(!p.includes('data-ad="delete"'));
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
  const p = { co: CO, way: 'visit', requestId: 'u1', tip: 2000, keptBy: null, sig: 'data:image/png;base64,S', sigCents: 12000 };
  assert.deepEqual(payBody(p), { ref: 'R1', action: 'pay', requestId: 'u1', tipCents: 2000, totalCents: 12000,
    method: 'card', card: 'visit', last4: '4242', authorized: true, consent: { signature: 'data:image/png;base64,S', cents: 12000 } });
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

test('nothing here takes a name the page already uses', () => {
  // A second `let payBusy` (Stylist pay has one) stops the whole console from
  // loading, and no other test here would notice: parse all of it.
  const at = html.indexOf('<script type="module">') + 22;
  const src = html.slice(at, html.indexOf('</script>', at)).replace(/^import .*$/gm, '');
  const AsyncFunction = (async () => {}).constructor;
  assert.doesNotThrow(() => new AsyncFunction(src));
  const ids = [...html.matchAll(/\sid="(pay[A-Z]\w+|invPay|sp[A-Z]\w+)"/g)].map((m) => m[1]);
  // payDlgTitle is drawn by each step of one window, never two at once.
  for (const id of new Set(ids)) if (id !== 'payDlgTitle') assert.equal(ids.filter((x) => x === id).length, 1, `#${id} is used once`);
});

test('a stylist is added with how they are paid, or a plain "decide later"', () => {
  const { invitePay } = lift(['dollarsToCents', 'invitePay']);
  assert.deepEqual(invitePay({ role: 'front_desk', type: 'commission', pct: '50' }), { pay: null });
  assert.match(invitePay({ role: 'stylist', type: '' }).error, /how they are paid/);
  assert.deepEqual(invitePay({ role: 'stylist', type: 'later' }), { pay: null });
  assert.deepEqual(invitePay({ role: 'stylist', type: 'commission', pct: '50' }), { pay: { payType: 'commission', stylistPct: 50 } });
  assert.equal(invitePay({ role: 'stylist', type: 'commission', pct: '' }).field, 'payPct');
  assert.equal(invitePay({ role: 'stylist', type: 'commission', pct: '150' }).field, 'payPct');
  assert.deepEqual(invitePay({ role: 'stylist', type: 'booth_renter', rent: '200', start: '2026-12-07' }),
    { pay: { payType: 'booth_renter', rentCents: 20000, rentStartsOn: '2026-12-07' } });
  assert.equal(invitePay({ role: 'stylist', type: 'booth_renter', rent: '', start: '2026-12-07' }).field, 'payRent');
  assert.equal(invitePay({ role: 'stylist', type: 'booth_renter', rent: '200', start: '' }).field, 'payStart');
  assert.match(html, /action: 'create', name, phone, email, role: el\.role\.value, avatar: device \? OB_AVATAR : charAvatar\(name\), \.\.\.\(how\.pay \? \{ pay: how\.pay \} : \{\}\)/);
});

test('with checkout off, adding a stylist asks nothing about pay', () => {
  assert.match(body('paintInvitePay'), /hidden = el\.role\.value !== 'stylist' \|\| !me\?\.salon\?\.checkout/);
  assert.match(html, /type: \$\('invPay'\)\.hidden \? 'later' : el\.payType\.value/);
});

test('signed out while checking a payment, the window lets go of the screen', () => {
  assert.match(body('checkPay'), /err\.message === 'signed out'\) \{ pay = null; closeDialog\(\$\('payDlg'\)\);/);
});

test('removing somebody with a balance asks first, and the answer follows to the next question', () => {
  assert.match(html, /err\.code !== 'HAS_BALANCE'\) throw err/);
  assert.equal(html.match(/\.\.\.\(r\.leaveBalance \? \{ leaveBalance: true \} : \{\}\)/g)?.length, 2);
});

test('pay chosen for somebody with no chair yet is shown and saved by their login', () => {
  // In their own Team window since Luis's final review (2026-12-10).
  assert.match(body('memberPayRow'), /pendingPay/);
  assert.match(html, /row\.dataset\.staff \? \{ staff: row\.dataset\.staff, arrangement/);
});

test('each visit behind a balance shows where the money went, to the cent', () => {
  const { shareLine, signedMoney } = lift(['shareLine', 'signedMoney']);
  assert.equal(signedMoney(4500), '$45.00');
  assert.equal(signedMoney(-4000), '− $40.00');
  const r = { kind: 'visit', method: 'card', keptBy: null, serviceCents: 10000, tipCents: 2000, refundedCents: 0,
    stripeFeeCents: 220, salonCents: 5000, rentCents: 0, cents: 6780 };
  // The stylist's part of the fee (Luis, 2026-12-05): $100 - $2.20 - $50 + $20 = $67.80.
  assert.equal(shareLine(r), 'Services $100.00 · Tip $20.00 · Card fee − $2.20 · Salon − $50.00');
  assert.equal(shareLine({ ...r, method: 'cash', keptBy: 'stylist', stripeFeeCents: 0, tipCents: 0, salonCents: 4500, refundedCents: 1000 }),
    'Services $100.00 · Refunded − $10.00 · Salon − $45.00 · You kept the cash');
  assert.equal(shareLine({ kind: 'staff_pay', cents: 100 }), '');
});

test('a card is saved from a profile on Stripe\'s page, and read back on return', () => {
  assert.match(body('saveClientCard'), /op: 'card-setup'/);
  assert.match(body('saveClientCard'), /location\.assign\(url\)/);
  assert.match(body('backFromCard'), /op: 'card-confirm'/);
  // The address is cleaned before anything is asked, so a reload cannot repeat it.
  const b = body('backFromCard');
  assert.ok(b.indexOf('history.replaceState') < b.indexOf("'card-confirm'"));
});

test('pay is added for people without a chair, once a press, and can be taken back', () => {
  assert.match(body('staffPayHtml'), /staffPay/);
  assert.match(html, /action: 'staff-pay', staffId[\s\S]{0,120}requestId/);
  assert.match(html, /action: 'staff-pay-undo', entryId/);
});

test('a client with no card can have one saved from checkout itself', () => {
  const b = body('payStaffHtml');
  assert.match(b, /NO_CARD'[\s\S]{0,200}data-pay="save-card"/);
  assert.match(html, /act === 'save-card'\) \{ saveClientCard\(b, apptOpen\?\.contactId\)/);
});

const UNPRICED = { ...CO, serviceCents: null, canPay: false, why: { code: 'NOT_PRICED', message: 'Give every service on the ticket a price first.' },
  methods: { card: { ok: false, why: null }, cash: { ok: false, why: null }, outside_card: { ok: false, why: null } },
  lines: [{ name: 'Single Process Color', priceCents: null }, { name: 'Gloss', priceCents: 3500 }] };
const staffStep = (co, { itemized = true, canPrice = true, pricing = false } = {}) => lift(['payStaffHtml', 'payLinesHtml', 'payPriceHtml', 'payPricing'],
  `const apptOpen = { itemized: ${itemized} }; const canPrice = () => ${canPrice}; let pay = { co: ${JSON.stringify(co)}, way: null, pricing: ${pricing}, note: null };`).payStaffHtml();

test('a visit with no price is priced in Checkout itself (RJ, 2026-12-17)', () => {
  const h = staffStep(UNPRICED);
  // A box for each service, the one already priced filled in, and a way on.
  assert.equal((h.match(/data-pp\b/g) || []).length, 2);
  assert.match(h, /aria-label="Price of Single Process Color"/);
  assert.match(h, /value="35\.00"/);
  assert.match(h, /data-pay="price-save"/);
  assert.doesNotMatch(h, /Show the client the total/);
  // Booked before itemizing: how it split was never recorded, so only the total is typed.
  const old = staffStep({ ...UNPRICED, lines: UNPRICED.lines.map((l) => ({ ...l, priceCents: null })) }, { itemized: false });
  assert.equal((old.match(/data-pp\b/g) || []).length, 1);
  assert.match(old, /aria-label="Total price"/);
  // Anybody who may not change a price is told why instead.
  const no = staffStep(UNPRICED, { canPrice: false });
  assert.doesNotMatch(no, /data-pp\b/);
  assert.match(no, /Give every service on the ticket a price first\./);
});

test('a priced visit goes straight to how they pay, and its price can still be put right', () => {
  const priced = { ...CO, serviceCents: 12000, lines: [{ name: 'Single Process Color', priceCents: 8500 }, { name: 'Gloss', priceCents: 3500 }] };
  const h = staffStep(priced);
  assert.doesNotMatch(h, /data-pp\b/);
  assert.match(h, /How is the client paying\?/);
  assert.match(h, /data-pay="price"/);
  assert.doesNotMatch(staffStep(priced, { canPrice: false }), /data-pay="price"/);
  const ed = staffStep(priced, { pricing: true });
  assert.match(ed, /value="85\.00"/);
  assert.match(ed, /data-pay="price-cancel"/);
});

test('the prices typed in Checkout are every service, in cents, or a reason', () => {
  const { pricesFrom } = lift(['centsOf', 'pricesFrom']);
  assert.deepEqual(pricesFrom(['85', '$35.50'], false), { send: { prices: [8500, 3550] } });
  assert.deepEqual(pricesFrom(['120'], true), { send: { total: 12000 } });
  assert.deepEqual(pricesFrom(['85', ''], false).bad, [1]);
  assert.deepEqual(pricesFrom(['lots', '35'], false).bad, [0]);
  assert.match(pricesFrom(['lots', '35'], false).error, /like 77/);
  assert.match(pricesFrom(['0', '0'], false).error, /more than \$0/);
  // One service given free beside a paid one is a price too.
  assert.deepEqual(pricesFrom(['85', '0'], false), { send: { prices: [8500, 0] } });
});

test('saving the price reads Checkout again from the server before anybody pays', () => {
  const b = body('savePayPrice');
  assert.match(b, /action: 'price'/);
  assert.ok(b.indexOf("action: 'price'") < b.indexOf('loadCheckout('), 'saved first, then read');
  assert.match(b, /pay !== mine/);
});

test('Checkout is there before the client is checked in, on any day (RJ, 2026-12-16)', () => {
  const draw = (a, co) => {
    const els = {};
    const at = (id) => { els[id] ||= { innerHTML: '', textContent: '', hidden: false }; return els[id]; };
    new Function('$', 'co', 'a', `${HELP}
      let apptOpen, priceEdit = null, svcEdit = null, diaryNoShowAfter = {}; const tktPay = co;
      const initialsOf = () => 'ZZ', statusChips = () => '', clientTag = () => '', ticketLines = () => '', canPrice = () => true, mayBeNoShow = () => false;
      const paintTicketDetails = () => {}, paintPaySection = () => {}, paintTicketHistory = () => {};
      ${body('paintTicket')}
      paintTicket(a);`)(at, co, a);
    return els.adMini.innerHTML;
  };
  const a = { ref: 'R1', status: 'booked', checkedInAt: null, guestName: 'ZZ' };
  const n = (h) => h.split('data-ad="checkout"').length - 1;
  const before = draw(a, CO);
  assert.equal(n(before), 1);
  assert.match(before, /data-ad="check_in"/);
  assert.equal(n(draw({ ...a, checkedInAt: '2026-12-16T15:00:00Z' }, CO)), 1, 'never twice');
  assert.equal(n(draw(a, { ...CO, canPay: false, why: { code: 'NO_PAY', message: 'x' } })), 0);
  assert.equal(n(draw(a, { on: false, ref: 'R1', payments: [] })), 0);
  // No price yet: Checkout is where it is typed, before check in and after Done too.
  assert.equal(n(draw(a, UNPRICED)), 1);
  assert.equal(n(draw({ ...a, checkedInAt: '2026-12-16T15:00:00Z' }, UNPRICED)), 1, 'never twice');
  assert.equal(n(draw({ ...a, status: 'completed', checkedInAt: '2026-12-16T15:00:00Z' }, UNPRICED)), 1);
  // Marked done first and paid for after; and refunded, to take the right amount.
  assert.equal(n(draw({ ...a, status: 'completed', checkedInAt: '2026-12-16T15:00:00Z' }, CO)), 1);
  assert.equal(n(draw({ ...a, checkedInAt: '2026-12-16T15:00:00Z' }, { ...CO, payments: [{ ...PAID, status: 'refunded' }] })), 1);
  // Paid ahead, a client may still need another day: only Move stays of the three.
  const paid = draw(a, { ...CO, canPay: false, payment: PAID, payments: [PAID] });
  assert.match(paid, /data-ad="move"/);
  assert.doesNotMatch(paid, /data-ad="(cancel|no_show|checkout)"/);
  assert.doesNotMatch(draw(a, { ...CO, canPay: false, payment: { ...PAID, status: 'charging' }, payments: [PAID] }), /data-ad="move"/);
  // And what stops it is said on the ticket whatever the day.
  const { ticketMoney } = lift(['ticketMoney', 'paymentRow', 'vpRefundPanel', 'vpRefundState', 'payWay'],
    `let tktPay = ${JSON.stringify({ ...CO, canPay: false, why: { code: 'NO_PAY', message: 'Set how Kim is paid first.' } })}; let vpRefund = null; let vpNote = null; let vpBusy = false;`);
  assert.match(ticketMoney({ ref: 'R1' }), /Set how Kim is paid first\./);
});

test('Payroll says what was paid ahead, and when it joins the balance', () => {
  const { ledgerSummary } = lift(['ledgerSummary'], "const signedMoney = finMoney; const shareLine = () => '';");
  const b = { earnedCents: 0, paidCents: 0, pendingCents: 0, availableCents: 0, owedCents: 0, settling: 0, aheadCents: 6780 };
  assert.match(ledgerSummary(b, { rows: [] }), /\$67\.80 was paid ahead for visits still to come\. It is added on the day of each visit\./);
  assert.doesNotMatch(ledgerSummary({ ...b, aheadCents: 0 }, { rows: [] }), /paid ahead/);
});
