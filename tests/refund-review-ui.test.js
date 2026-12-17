/**
 * The refund review on the screens (RJ, 2026-12-17), read from
 * staff/index.html: Refund on a ticket or a fee only asks, with a reason;
 * the request waits in Fees to review, where the owner or an admin approves
 * (after a yes) or declines it. The rules are refund-review.integration's.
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
const constSrc = (name) => html.match(new RegExp(`const ${name} = [\\s\\S]*?;\\r?\\n`))[0];
const HELP = `
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const ic = () => ''; const LOCALE = 'en-US'; const fmtWhen = () => 'Dec 17';
  const finMoney = (c) => '$' + (c / 100).toFixed(2);
  const cardLabel = (c) => c.brand + ' ' + c.last4;`;
const lift = (names, extra = '') => new Function(`${HELP}\n${extra}\n${names.map(body).join('\n')}\nreturn { ${names.join(', ')} };`)();

const PAID = { id: 'p1', method: 'card', status: 'paid', card: { brand: 'Visa', last4: '4242' }, serviceCents: 1500, tipCents: 0, totalCents: 1500, refundedCents: 0 };
const ASK = { id: 'r1', kind: 'visit', paymentId: 'p1', client: 'ZZ Ann', stylist: 'ZZ Nina', method: 'card', card: { brand: 'Visa', last4: '4242' },
  amountCents: 1500, totalCents: 1500, refundedCents: 0, reason: 'ZZ <b>wrong</b> service', status: 'pending', askedBy: 'ZZ Nina', askedAt: '2026-12-17T05:00:00Z', stale: false, checking: false };

const ticket = (refunds, vpRefund = null, p = PAID) => lift(['ticketMoney', 'paymentRow', 'vpRefundPanel', 'payWay', 'vpRefundState'],
  `${constSrc('PAY_STATUS')} let tktPay = ${JSON.stringify({ on: true, ref: 'R1', payment: p, payments: [p], canRefund: true, refunds })};
   let vpRefund = ${JSON.stringify(vpRefund)}; let vpNote = null; let vpBusy = false;`).ticketMoney({ ref: 'R1' });

test('the ticket: Refund asks for an amount and a reason, then says it waits for review', () => {
  assert.match(ticket([]), /data-vp="refund"/);
  const panel = ticket([], { id: 'p1', step: 'amount', text: '15.00', why: '' });
  assert.match(panel, /data-vp-amt/);
  assert.match(panel, /data-vp-why/);
  assert.match(panel, /data-vp="refund-go"[^>]*>Send for review</);
  assert.match(panel, /Nothing is refunded until the owner or an admin approves it\./);

  const waits = ticket([ASK]);
  assert.match(waits, /Refund waiting for review/);
  assert.match(waits, /\$15\.00/);
  assert.doesNotMatch(waits, /data-vp="refund"/, 'one at a time');
  assert.ok(waits.includes('ZZ &lt;b&gt;wrong&lt;/b&gt; service') && !waits.includes('<b>wrong</b>'));

  const no = ticket([{ ...ASK, status: 'declined', decidedBy: 'ZZ Owner' }]);
  assert.match(no, /Refund declined/);
  assert.match(no, /data-vp="refund"/, 'it can be asked for again');
});

const review = (r, { can = true, confirm = null, busy = false } = {}) => lift(['refundReqRow'],
  `${constSrc('FEE_KIND')} ${constSrc('REFUND_REQ')} const feeBusy = new Set(${busy ? "['r1']" : ''}); const feeNotes = new Map(); const refundAsk = ${JSON.stringify(confirm)};
   const feeData = { canApproveRefunds: ${can} };`).refundReqRow(r);

test('Fees to review: the owner approves after a yes, or declines; anyone else only sees it waiting', () => {
  const row = review(ASK);
  for (const x of ['ZZ Ann', 'ZZ Nina', '$15.00', 'Visa 4242', 'data-refund-act="ask"', 'data-refund-act="decline"', 'Waiting for review']) assert.ok(row.includes(x), x);
  assert.ok(!row.includes('<b>wrong</b>'));
  assert.ok(!row.includes('data-refund-act="approve"'), 'Approve asks first');
  const sure = review(ASK, { confirm: 'r1' });
  assert.match(sure, /Refund \$15\.00\?/);
  assert.match(sure, /data-refund-act="approve"/);
  assert.doesNotMatch(review(ASK, { can: false }), /data-refund-act/);
  assert.match(review(ASK, { confirm: 'r1', busy: true }), /data-refund-act="approve" disabled/);
});

test('cash is given back by hand, and a request that no longer fits can only be declined', () => {
  assert.match(review({ ...ASK, method: 'cash', card: null }, { confirm: 'r1' }), /Give the money back yourself\. This only records it\./);
  const stale = review({ ...ASK, stale: true });
  assert.ok(!stale.includes('data-refund-act="ask"'));
  assert.match(stale, /data-refund-act="decline"/);
  const checking = review({ ...ASK, checking: true });
  assert.match(checking, /data-refund-act="ask"/);
  assert.ok(!checking.includes('data-refund-act="decline"'), 'the server refuses it until Stripe has answered');
  const done = review({ ...ASK, status: 'approved', decidedBy: 'ZZ Owner' });
  assert.match(done, /Refunded/);
  assert.ok(!done.includes('data-refund-act'));
});

test('nothing on the page refunds at once any more', () => {
  assert.match(body('refundAct'), /JSON\.stringify\(\{ refund: id, action \}\)/);
  assert.match(body('refundAct'), /feeBusy\.has\(id\)\) return/);
  assert.match(body('feeRefundPanel'), /data-fee-why/);
  // Every ask carries the reason and the refunded total that was on the screen.
  assert.equal((html.match(/expectedRefundedCents: [\w.]+, reason: /g) || []).length, 2);
  assert.equal((html.match(/action: 'refund'/g) || []).length, 2);
});

test('each new line has its Spanish', () => {
  for (const s of ['Refund waiting for review', 'Waiting for review', 'Send for review', 'Why?', 'Decline', 'Approve refund', 'Declined', 'Refund declined',
    'Nothing is refunded until the owner or an admin approves it.', 'Refunds wait here too, until the owner or an admin approves them.',
    'Say why, so it can be reviewed.', 'Refund request', 'Nothing waiting for a decision.', 'Nothing decided yet.', 'Declined. Nothing was refunded.',
    'Sent for review. Nothing is refunded until the owner or an admin approves it.']) {
    assert.ok(html.includes(`'${s}':`), s);
  }
});
