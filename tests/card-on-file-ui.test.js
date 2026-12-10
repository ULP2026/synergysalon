/**
 * Card on file in the console (Task 12), read from staff/index.html: the
 * promises the page makes that no server test can see. The three Money
 * cards, the desk's card choice, the ticket's Payment line, Appt. Book's
 * "Awaiting card", the Spanish layer for every new phrase, and Karen's guide.
 * Pure functions are lifted out of the page and run here, so the policy save
 * and the consent preview are tested as they behave, not only as text.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { APP_GUIDE } from '../api/_lib/karen-knowledge.js';

const html = readFileSync(new URL('../staff/index.html', import.meta.url), 'utf8');
const body = (name) => {
  const at = html.search(new RegExp(`(?:async )?function ${name}\\(`));
  assert.ok(at >= 0, `${name} is in the page`);
  const rest = html.slice(at);
  return rest.slice(0, rest.search(/\r?\n\}\r?\n/) + 3);
};
/** A function of the page, run here: `name` and whatever it needs from `deps`. */
const lift = (names, extra = '') => new Function(`${extra}\n${names.map(body).join('\n')}\nreturn { ${names.join(', ')} };`)();

const dict = (() => {
  const a = html.indexOf('const I18N_ES = {');
  const b = html.indexOf('function i18n(text)');
  return new Function(`${html.slice(a, b)}\nreturn { I18N_ES, I18N_ES_RX };`)();
})();
const es = (t) => {
  if (Object.hasOwn(dict.I18N_ES, t)) return dict.I18N_ES[t];
  for (const [rx, to] of dict.I18N_ES_RX) if (rx.test(t)) return t.replace(rx, to);
  return null;
};

test('Money has the no-show policy and the fees; the pay rules are on Salon Settings', () => {
  // Luis's final review (2026-12-10): each person's pay is in their own Team
  // window; the salon-wide pay rules moved to Salon Settings.
  const money = html.slice(html.indexOf('id="set-payment"'));
  for (const id of ['nsCard', 'feeCard']) assert.ok(money.includes(`id="${id}"`), `#${id} is on Money`);
  const salon = html.slice(html.indexOf('id="set-me"'), html.indexOf('id="set-team"'));
  assert.ok(salon.includes('id="payCard"'), '#payCard is on Salon Settings');
  assert.match(body('renderFinance'), /renderMoneyCards\(\)/);
});

test('who may act comes from the server, never a role check of the console', () => {
  for (const name of ['paintPolicyCard', 'paintPayCard', 'feeActs', 'paintFeeCard']) {
    const b = body(name);
    assert.ok(!/canManageTeam|canAdmin|\.role\b/.test(b), `${name} reads canEdit / canReview, not a role`);
  }
  assert.match(body('paintPolicyCard'), /c\.canEdit/);
  assert.match(body('paintPayCard'), /c\.canEdit/);
  assert.match(body('feeActs'), /f\.canDecide/);
  assert.match(body('loadFees'), /canReview/);
});

test('the policy save sends only what changed, and never a fee: there is no salon fee', () => {
  const { policyChanges, dollarsToCents } = lift(['dollarsToCents', 'policyChanges']);
  assert.equal(dollarsToCents('25'), 2500);
  assert.equal(dollarsToCents('$25.5'), 2550);
  assert.equal(dollarsToCents('0.29'), 29);
  assert.equal(dollarsToCents('1,025.50'), 102550);
  assert.equal(dollarsToCents(''), null);
  assert.ok(Number.isNaN(dollarsToCents('25.505')));
  assert.ok(Number.isNaN(dollarsToCents('ten')));

  const stored = { on: true, windowHours: 24, graceMin: 20, stylists: ['dina', 'gone'], version: 3 };
  const known = ['dina', 'kim'];
  const form = { on: true, windowHours: '24', graceMin: '20', every: false, stylists: ['dina'] };
  // Nothing typed differently: nothing sent, though "gone" (switched off) is
  // in the stored list and not on screen.
  assert.deepEqual(policyChanges(stored, form, known), { patch: {} });
  assert.deepEqual(policyChanges(stored, { ...form, windowHours: '48' }, known), { patch: { windowHours: 48 } });
  assert.deepEqual(policyChanges(stored, { ...form, stylists: ['kim', 'dina'] }, known), { patch: { stylists: ['dina', 'kim'] } });
  assert.deepEqual(policyChanges(stored, { ...form, every: true }, known), { patch: { stylists: null } });
  assert.deepEqual(policyChanges(stored, { ...form, on: false, stylists: [] }, known), { patch: { on: false, stylists: [] } });
  assert.deepEqual(policyChanges(stored, { ...form, stylists: [] }, known),
    { error: 'Choose at least one stylist, or switch the policy off' });
  // Luis via Chief, 2026-12-02: no salon-wide fee, so none is ever sent.
  assert.deepEqual(policyChanges({ ...stored, feeCents: 2500 }, { ...form, fee: '30' }, known), { patch: {} });
  // Each stylist's own fee sits on the card since 2026-12-09 (`fees`, by
  // stylist), but the policy itself never carries a salon-wide one.
  assert.doesNotMatch(body('policyForm'), /fees*:|feeCents/);
  assert.doesNotMatch(body('paintPolicyCard'), /id="nsFee"|feeCents/);
  const hint = "There is no salon fee. Each stylist's fee is beside their name, and they can also set it in their own settings. $0 or empty is none.";
  assert.ok(html.includes(hint));
  assert.ok(es(hint));
  assert.ok(html.includes('Only stylists with a login and a fee of their own are asked for a card.'));
  assert.ok(es('Only stylists with a login and a fee of their own are asked for a card.'));
});

test('fees: every action is locked while in flight, refunds confirm and say what was refunded', () => {
  const act = body('feeAct');
  assert.match(act, /feeBusy\.has\(id\)\) return/);
  assert.match(act, /feeBusy\.add\(id\)/);
  assert.match(act, /finally \{\s*feeBusy\.delete\(id\)/);
  assert.match(act, /REFUND_DONE/);
  assert.match(act, /That refund already went through\./);
  assert.match(act, /refreshFee\(id\)/);
  assert.match(body('feeActs'), /feeBusy\.has\(f\.id\) \? ' disabled'/);
  const panel = body('feeRefundPanel');
  assert.match(panel, /Already refunded: /);
  assert.match(panel, /refund-go/);
  assert.match(panel, /refund-next/);
  // Resend's notSent reasons are shown, share by share.
  assert.match(act, /notSent/);
  for (const code of ['paid_after_waive', 'stale_attempt_paid', 'charge_mismatch', 'payout_pending', 'payout_failed',
    'payout_unknown', 'send_error', 'not_created', 'no_arrangement', 'payouts_off']) {
    assert.match(html, new RegExp(`\\n  ${code}: '`), `${code} is explained in plain words`);
  }
});

test('stylist pay: two-decimal percentages, rent by amount, period and start, never an account id', () => {
  const row = body('payRow');
  assert.match(row, /Connected/);
  assert.match(row, /Not connected/);
  assert.ok(!/stripe_account_id|acct_/.test(row));
  assert.match(body('payFromRow'), /\\d\{1,2\}/);
  for (const k of ['data-pay-pct', 'data-pay-rent', 'data-pay-period', 'data-pay-start']) assert.ok(row.includes(k), k);
  assert.match(row, /rentDueCents/);
  assert.match(row, /platformDueCents/);
});

test('the client step offers the card on file with its confirm tick, or a card link', () => {
  const pane = html.slice(html.indexOf('<section class="bw-pane" data-step="client"'), html.indexOf('</section>', html.indexOf('id="bookCof"')));
  assert.ok(pane.includes('id="bookCof"'));
  assert.ok(pane.includes('id="bookCofOkText"'));
  // The tick names the card, the fee and the window from the policy that
  // will be stored, and the booking carries that policy's version.
  assert.match(body('cofConsentLine'),
    /Client confirmed the card ending \$\{card\.last4\} and agreed to the \$\{finMoney\(cofFeeFor\(slug\)\)\} no-show fee \(\$\{p\.windowHours\}-hour cancellation window\)/);
  assert.match(body('paintBookCof'), /cofConsentLine\(card, \$\('bookStylist'\)\.value\)/);
  assert.match(body('bookCofBody'), /policyVersion: cofPolicyVersion\(\)/);
  assert.ok(pane.includes('Send card link'));
  assert.match(body('paintBookCof'), /Card on file: \$\{cardLabel\(card\)\}/);
  const cof = body('bookCofBody');
  assert.match(cof, /cardConfirmed: way === 'saved'/);
  const submit = html.slice(html.indexOf("$('bookForm').onsubmit"), html.indexOf('// ───────────────────────────── Karen'));
  assert.match(submit, /\.\.\.cof,/);
  assert.match(submit, /CARD_NEEDED/);
  assert.match(submit, /NO_SAVED_CARD/);
  const { cardLabel } = lift(['cardLabel'], "const CARD_BRANDS = { visa: 'Visa', mastercard: 'Mastercard' };");
  assert.equal(`Card on file: ${cardLabel({ brand: 'visa', last4: '4242' })}`, 'Card on file: Visa •••• 4242');
});

test('Karen carries the card choice through her steps to /api/staff/book', () => {
  assert.match(body('kNext'), /kAskCard\(\)/);
  assert.match(body('kAskCard'), /deskCardFor\(karen\.contact\)/);
  const book = body('kDoBook');
  assert.match(book, /card: karen\.card, cardConfirmed: karen\.card === 'saved'/);
  assert.match(book, /CARD_NEEDED/);
});

test('the ticket Payment line handles every payment status', () => {
  const pay = body('ticketPayment');
  for (const status of ['not_tracked', 'awaiting_card', 'card_saved', 'fee_pending', 'fee_waived', 'fee_paid', 'fee_failed', 'fee_refunded']) {
    // not_tracked is the default branch: everything before card on file.
    if (status === 'not_tracked') assert.match(pay, /default: \{/);
    else assert.ok(pay.includes(`case '${status}'`), status);
  }
  for (const words of ['Awaiting card · until ', 'Card saved · ', 'No-show fee awaiting review', "'Fee paid'", 'Fee failed: ', "'Waived'"]) {
    assert.ok(pay.includes(words), words);
  }
  assert.ok(pay.includes('Send card link') && pay.includes('Use saved card'));
  assert.match(html, /action: saved \? 'card-saved' : 'card-link'/);
});

test('with card charges off the policy cannot be switched on, and the desk says why', () => {
  const card = body('paintPolicyCard');
  assert.match(card, /!c\.chargesReady && !f\.on \? ' disabled/);
  assert.ok(!html.includes('A card can still be saved'));
  assert.ok(card.includes("Card charges aren't switched on yet. Turning the policy on now would stop bookings with the covered stylists."));
  assert.match(body('cofCovers'), /!cofChargesOff\(\) && cofPolicyCovers/);
  assert.match(body('paintBookCof'), /Card charges are off, so this stylist can't be booked until they're back on\./);
  assert.match(body('bookCofBody'), /bookCofBlocked\(\)/);
});

test('a card the desk cannot use is looked up again for the real reason', () => {
  const submit = html.slice(html.indexOf("$('bookForm').onsubmit"), html.indexOf('// ───────────────────────────── Karen'));
  assert.ok(!/reason: 'no_destination'/.test(submit), 'not assumed');
  assert.match(html, /\n  expired: 'Their saved card has expired\.',/);
});

test('Appt. Book marks a held visit "Awaiting card"', () => {
  assert.match(body('dayCard'), /a\.awaitingCard \? '<span class="ln aw">Awaiting card<\/span>'/);
  assert.match(body('cardMarks'), /a\.awaitingCard/);
});

const PHRASES = [
  // The no-show policy
  'No-show policy', 'Bookings with the stylists it covers need a card on file, and a client who misses the visit or cancels late can be charged the fee.',
  "Card charges aren't switched on yet. Turning the policy on now would stop bookings with the covered stylists.",
  "Card charges are off, so the covered stylists can't be booked until they're back on.",
  "Card charges are off, so this stylist can't be booked until they're back on.",
  'A fee is never charged on its own: each one waits in Fees to review for a person to approve it.',
  'Policy', 'On', 'Off', 'Fee', 'Not set', 'Cancel window (hours)', 'Grace period (minutes)', 'Stylists covered', 'Every stylist',
  'None', 'What guests agree to', 'Only the salon owner or an admin can change this.', 'On: covered stylists’ bookings need a card.',
  'Off: no card is asked for.', 'No-show policy on', 'In dollars and cents.', 'Only these', 'No stylists yet.',
  'Type a fee to see what guests will agree to.', 'Save policy', 'Type the fee in dollars and cents, like 25 or 25.50.',
  'Type the cancel window in whole hours.', 'Type the grace period in whole minutes.',
  'Choose at least one stylist, or switch the policy off', 'Nothing has changed.', 'The no-show policy is saved.',
  // Stylist pay
  'Stylist pay', 'How each stylist is paid decides how a fee is split: a commission share, or booth rent the salon takes from their share.',
  'Stripe', 'Rent owed', 'Owed to the platform', 'Pay', 'Commission', 'Booth renter', 'Stylist’s share (%)', 'Rent', 'Every', 'Starting',
  'Who pays a dispute fee', 'The salon', 'The stylist', 'The platform', 'Unpaid rent carries forward',
  'Off: only this period’s rent is taken from a fee.', 'Save pay settings',
  'Type the stylist’s share as a percentage from 0 to 100, with up to two decimals.', 'Type the rent in dollars and cents.',
  'Choose the day the rent starts.', 'Pay settings saved.', 'Saved.',
  // Fees to review
  'Fees to review', 'No-show and late-cancel fees wait here for a person. Nothing is charged until someone approves it.',
  'Card charges are not switched on yet, so Approve cannot charge anything yet.', 'Waiting', 'Decided',
  'No fees waiting for a decision.', 'No fees decided yet.', 'The stylist decides each no-show fee for their own clients.',
  'No-show', 'Late cancel', 'Awaiting review', 'Charging', 'Needs the client’s bank', 'Waived', 'Refunded', 'Disputed',
  'Refunded after a dispute', 'Approve', 'Waive', 'Try again', 'Refund', 'Resend payout', 'Amount to refund',
  'Some of it was not sent:', 'That refund already went through.',
  'Approved. The card is being charged.', 'Tried again. The card is being charged.', 'Waived. Nothing is charged.', 'Refunded.',
  'Payout sent again.', 'Approved. The card was charged.',
  'The client’s bank wants the client to approve this charge, so nothing was taken. Ask them to call their bank, then press Try again, or waive it.',
  'The client was charged after this fee was waived. Check the payment in Stripe and refund it there if it should not stand.',
  'An earlier try went through after the fee was tried again. Check the payment in Stripe before doing anything else.',
  'What Stripe charged does not match this fee, so nothing was paid out. Check the payment in Stripe.',
  'Paid. A share is waiting for the stylist or the salon to connect Stripe.',
  'Paid, but Stripe refused a payout. Fix the account in Stripe, then press Resend payout.',
  'Paid. Stripe did not answer about a payout, so the app checks with Stripe before sending it again.',
  'Stripe refused this payout. Fix the account in Stripe, then press Resend payout.',
  'This payout was never made. Press Resend payout to send it.',
  'Paid, but the stylist had no pay set up, so nothing was split. The money waits for the salon to decide.',
  // The desk, Karen and the ticket
  'Client confirmed the card and the no-show fee', 'Send card link', 'The time is held until they save a card. If they don’t, it goes back on the book.',
  'This stylist needs a card on file.', 'A new client gets a card link.', 'No card on file for this client.',
  'Their saved card cannot be reused: the app has no email or phone kept with it to check it is them.',
  'Could not check their card on file.', 'Choose how the card comes in: their card on file, or a card link.',
  'Tick the client’s confirmation first, or send a card link.', 'Did the client confirm the last 4 digits?',
  'Could not read the no-show policy. Close this and try again, or send a card link.', 'Charging…', 'Disputed',
  'Yes, they confirmed the last 4', "I'll send them a card link. The time is held until they save a card.",
  'Tap "Yes, they confirmed the last 4", or "Send card link".', 'Tap "Send card link" to hold the time and send it.',
  'The time is held until they save a card.', 'Card', 'Card link sent.', 'Change something',
  'The card link could not be sent: open the appointment to send it again.',
  'Awaiting card', 'Card saved', 'No-show fee awaiting review', 'Late-cancel fee awaiting review', 'Fee paid', 'Fee refunded',
  'Use saved card', 'Card saved. The appointment is confirmed.',
];

const PATTERNS = [
  'Card on file: Visa •••• 4242', 'Card saved · Visa •••• 4242',
  'Client confirmed the card ending 4242 and agreed to the $25.00 no-show fee (24-hour cancellation window)',
  'Ask the client to confirm: Client confirmed the card ending 4242 and agreed to the $25.00 no-show fee (24-hour cancellation window).', 'Awaiting card · until 3:45 PM',
  'Awaiting card · until Tomorrow, Nov 27, 3:45 PM', 'Fee failed: Your card was declined.',
  'Fee failed: Paid, but Stripe refused a payout. Fix the account in Stripe, then press Resend payout.',
  'Waiting (3)', 'Marked by Dina Lara', '$5.00 refunded', 'Already refunded: $5.00 of $25.00.', 'Refund $10.00?', 'Up to $20.00.',
  'Type an amount from $0.01 to $20.00.', 'No-show policy: $25.00 if they miss it or cancel less than 24 hours before.',
  'Held for Marian Test. Card link sent to m•••@g•••.com.', 'Held for Marian Test. Card link sent.',
  'Held for Marian Test. The card link could not be sent: open the appointment to send it again.',
  'Card link sent to m•••@g•••.com.',
  'Stylist’s share: Stripe could not reach the account.',
];

/**
 * The phrases kept in the page's own maps, read from the code rather than
 * typed out again, so a wording added to one of them later is checked too.
 */
const MAPS = ['FEE_WHY', 'FEE_DONE', 'SHARE_NAME', 'DESK_CARD_WHY', 'FEE_KIND', 'FEE_STATUS'];
function mapWords() {
  const out = [];
  for (const name of MAPS) {
    const at = html.indexOf(`const ${name} = {`);
    assert.ok(at >= 0, `${name} is in the page`);
    const src = html.slice(at, html.indexOf('};', at) + 2);
    const value = new Function(`${src}\nreturn ${name};`)();
    for (const v of Object.values(value)) out.push(...(Array.isArray(v) ? v.slice(1) : [v]));
  }
  return out;
}

test('every new English phrase is in the Spanish layer', () => {
  const words = [...PHRASES, ...mapWords(), 'the card did not go through.'];
  const missing = words.filter((p) => !Object.hasOwn(dict.I18N_ES, p));
  assert.deepEqual(missing, [], 'add these to I18N_ES by their exact English text');
  for (const p of PHRASES) assert.ok(html.includes(p), `"${p}" is used on the page`);
  for (const t of PATTERNS) {
    const out = es(t);
    assert.ok(out && out !== t, `"${t}" has a Spanish pattern`);
    assert.ok(!/Awaiting|Card on file|Held for|Fee failed|Refund |refunded|Marked by|Waiting|Up to|No-show policy/.test(out), `"${out}" is all Spanish`);
  }
  // A reason the console wrote is translated inside "Fee failed:"; Stripe's own words stay as they came.
  assert.ok(es('Fee failed: Paid, but Stripe refused a payout. Fix the account in Stripe, then press Resend payout.').includes('Stripe rechazó'));
});

// Found in the Stripe sandbox run of 2026-11-27.
test('after Approve, "being charged" is said only while the fee is charging', () => {
  const fees = html.slice(html.indexOf('const FEE_DONE = {'), html.indexOf('};', html.indexOf('const FEE_DONE = {')) + 2);
  const { feeDoneNote } = lift(['feeDoneNote'], fees);
  assert.equal(feeDoneNote('approve', { status: 'charging' }), 'Approved. The card is being charged.');
  assert.equal(feeDoneNote('retry', { status: 'charging' }), 'Tried again. The card is being charged.');
  assert.equal(feeDoneNote('approve', { status: 'succeeded' }), 'Approved. The card was charged.');
  for (const status of ['failed', 'requires_action']) {
    assert.equal(feeDoneNote('approve', { status }), null, `no "being charged" under ${status}`);
    assert.equal(feeDoneNote('retry', { status }), null);
  }
  assert.equal(feeDoneNote('waive', { status: 'waived' }), 'Waived. Nothing is charged.');
  assert.match(body('feeAct'), /feeDoneNote\(action, r\.fee\)/);
});

test('a bank that wants the client says so in plain words, never Stripe\'s developer text', () => {
  assert.match(body('feeRow'), /const why = feeWhyFor\(f\)/);
  const at = html.indexOf('const FEE_BANK = ');
  const { feeWhyFor } = new Function(`${html.slice(html.indexOf('const FEE_WHY = {'), html.indexOf('const RESENDABLE'))}\nreturn { feeWhyFor };`)();
  assert.ok(at > 0);
  const dev = 'If the customer is off session, ask them to return to your application to complete the payment.';
  const shown = feeWhyFor({ status: 'requires_action', error: dev });
  assert.ok(!shown.includes('off session') && shown.startsWith('The client’s bank wants'), shown);
  assert.equal(feeWhyFor({ status: 'failed', error: 'Your card was declined.' }), 'Your card was declined.', 'a card\'s own refusal stays as it came');
});

test('a charging fee is read again until it is decided, without a reload', () => {
  assert.match(body('watchCharging'), /refreshFee\(id\)/);
  assert.match(body('watchCharging'), /if \(!feeRefund\) paintFeeCard\(\)/, 'never redrawn under a refund being typed');
  assert.match(body('loadFees'), /watchCharging\(true\)/);
  assert.match(body('feeAct'), /watchCharging\(true\)/);
});

test("Karen's guide knows the screens", () => {
  for (const words of ['No-show policy', 'Fees to review', 'card link']) assert.ok(APP_GUIDE.includes(words), words);
  assert.ok(APP_GUIDE.includes('Stylist pay'));
  assert.ok(APP_GUIDE.includes('Client confirmed the card ending 4242 and agreed to the $25.00 no-show fee (24-hour cancellation window)'));
  assert.ok(!/Luis/.test(APP_GUIDE), 'the guide names nobody for switching charges on');
  // She explains the app as it is now (2026-12-01): each stylist's own fee,
  // none without a login, the stylist alone deciding, and the alert.
  assert.ok(APP_GUIDE.includes('No-show & late-cancel fee'), "the stylist's own fee box");
  assert.ok(APP_GUIDE.includes('has no fee and no prices until they have a login'));
  // No salon fee (Luis via Chief, 2026-12-02): $0 or empty is none, and no card.
  assert.ok(APP_GUIDE.includes('there is no salon fee'));
  assert.ok(APP_GUIDE.includes('$0 or empty is no fee, and then no card is asked for'));
  assert.ok(!APP_GUIDE.includes("the salon's fee"));
  assert.ok(APP_GUIDE.includes('The stylist whose client it is decides the fee'));
  assert.ok(APP_GUIDE.includes('Is this a no-show?'));
});

// Luis, 2026-12-01: each stylist's own no-show fee, beside their prices;
// none for a chair with no login (via Chief, same day).
test("the no-show fee sits beside the prices, is read with them, and is not offered to a chair with no login", () => {
  const work = html.slice(html.indexOf('<div class="mw-svc">'), html.indexOf('<div class="mw-hrs">'));
  assert.ok(work.includes('id="memberNoShowFee"'), 'in the shared Services & pricing block (My Settings, Team, setup)');
  assert.ok(work.includes('No-show &amp; late-cancel fee'));
  assert.match(body('readServices'), /out\.noShowFee = \$\('memberNoShowFee'\)\.value\.trim\(\)/);
  assert.match(body('paintServices'), /\$\('memberNoShowFee'\)\.value = /);
  assert.match(body('paintServices'), /\$\('memberNoShowFee'\)\.placeholder = /);
  assert.match(body('openMember'), /\$\('memberFeeWrap'\)\.hidden = noPrices;/);
  // The setup steps borrow it with the services, and give it back.
  assert.match(html, /\$\('obSvcSlot'\)\.after\(\$\('memberFeeWrap'\)\)/);
  assert.match(body('obSvcsHome'), /\$\('memberNotesWrap'\)\.after\(fee\)/);
  assert.equal(es('No-show & late-cancel fee'), 'Tarifa por no presentarse o cancelar tarde');
  // $0 or empty is no fee and no card (Luis via Chief, 2026-12-02); never a salon fee.
  assert.ok(html.includes('Charged only after you confirm a no-show or a late cancel. $0 or empty means no fee, and no card is asked for.'));
  assert.ok(es('Charged only after you confirm a no-show or a late cancel. $0 or empty means no fee, and no card is asked for.'), 'its help line has Spanish too');
  assert.match(body('paintServices'), /\$\('memberNoShowFee'\)\.placeholder = '0\.00'/);
  assert.doesNotMatch(body('paintServices'), /policy\?\.feeCents/);
});

// Luis via Chief, 2026-12-02: no service prices for a stylist until they
// have a login. The Team window hides a login-less chair's price boxes and
// says why; the server keeps none sent for it (roster.js).
test('a chair with no login is shown no price boxes, and is told why', () => {
  assert.match(body('openMember'), /\$\('memberSvcs'\)\.classList\.toggle\('no-prices', noPrices\)/);
  assert.match(body('openMember'), /const noPrices = Boolean\(noLogin && !m\?\.feeLogin\)/);
  assert.match(body('openMember'), /\$\('memberNoPrices'\)\.hidden = !noPrices/);
  assert.match(body('workTo'), /\$\('memberSvcs'\)\.classList\.remove\('no-prices'\)/, 'never in your own settings');
  assert.match(html, /#memberSvcs\.no-prices \.svc-f\.price \{ display: none; \}/);
  assert.ok(html.includes('id="memberNoPrices"'));
  assert.ok(html.includes('No prices or no-show fee until this stylist has a login. Their services and minutes still count.'));
  assert.ok(es('No prices or no-show fee until this stylist has a login. Their services and minutes still count.'));
});

test("the desk reads out, ticks and sends the stylist's own fee, and covers only chairs with a login", () => {
  const { cofFeeFor, cofPolicyCovers } = lift(['cofFeeFor', 'cofPolicyCovers'],
    `let moneyCfg = { policyActive: true, policy: { feeCents: 2500, windowHours: 24, stylists: null },
       chairs: { a: { fee: 4000, login: true }, b: { fee: null, login: true }, c: { fee: 3000, login: false } } };
     let bookStylistsFor = () => [{ slug: 'c' }, { slug: 'a' }];`);
  assert.equal(cofFeeFor('a'), 4000);
  assert.equal(cofFeeFor('b'), null, "no fee of their own: none, never the salon's");
  assert.equal(cofPolicyCovers('a'), true);
  assert.equal(cofPolicyCovers('b'), false, 'no fee, no card');
  assert.equal(cofPolicyCovers('c'), false, 'no login, never covered');
  assert.equal(cofPolicyCovers('any'), true, 'first available can land on a covered chair');
  // First available has no one fee to read out: the card on file needs the stylist picked.
  assert.match(body('bookCofBody'), /way === 'saved' && \$\('bookStylist'\)\.value === 'any'\) return \{ error: COF_PICK_STYLIST \}/);
  assert.ok(html.includes("const COF_PICK_STYLIST = 'Pick the stylist to use their card on file: each stylist sets their own fee. Or send a card link.';"));
  assert.ok(es('Pick the stylist to use their card on file: each stylist sets their own fee. Or send a card link.'));
  // Karen likewise: for first available she offers the card link only.
  assert.match(body('kAskCard'), /if \(info\.card && karen\.stylist !== 'any'\)/);
  assert.match(body('kAskCard'), /karen\.stylist === 'any' \? COF_PICK_STYLIST/);
  assert.match(body('cofConsentLine'), /finMoney\(cofFeeFor\(slug\)\)/);
  assert.match(body('bookCofBody'), /policyFee: cofFeeFor\(\$\('bookStylist'\)\.value\)/);
  assert.match(body('paintBookCof'), /cofConsentLine\(card, \$\('bookStylist'\)\.value\)/);
  assert.match(html, /policyFee: cofFeeFor\(karen\.stylist\)/);
  assert.match(html, /policyFee: cofFeeFor\(a\.stylistSlug\)/);
});

// Luis, 2026-12-01: "stylist alone". Approve, Waive and Try again only on a
// fee the server says is this person's to decide; refunds stay the owner's.
test('Approve and Waive show only on a fee this person decides, and the card says who decides', () => {
  const { feeActs } = lift(['feeActs'], `const feeBusy = new Set(); const RESENDABLE = [];
    const esc = (s) => String(s); let feeRefund = null;
    let feeData = { canReview: true }; let moneyCfg = { canEdit: true };`);
  const mine = feeActs({ id: 'a', status: 'pending_review', canDecide: true, amountCents: 2500 });
  assert.match(mine, /data-fee-act="approve"/);
  assert.match(mine, /data-fee-act="waive"/);
  const theirs = feeActs({ id: 'b', status: 'pending_review', canDecide: false, amountCents: 2500 });
  assert.doesNotMatch(theirs, /approve|waive/, "the owner sees it but it is not theirs");
  assert.doesNotMatch(feeActs({ id: 'c', status: 'failed', canDecide: false, amountCents: 2500 }), /retry/);
  const orphan = feeActs({ id: 'e', status: 'pending_review', canDecide: false, canWaive: true, amountCents: 2500 });
  assert.match(orphan, /data-fee-act="waive"/, "a departed stylist's fee: the owner may waive it");
  assert.doesNotMatch(orphan, /approve/, 'but never approve it');
  assert.match(feeActs({ id: 'd', status: 'succeeded', canDecide: false, amountCents: 2500, refundedCents: 0 }), /data-fee-act="refund"/,
    'refunds are still the owner\'s');
  assert.ok(body('paintFeeCard').includes('The stylist decides each no-show fee for their own clients.'));
  assert.ok(es('The stylist decides each no-show fee for their own clients.'));
});

// Luis, 2026-12-01: a red "Is this a no-show?" once the grace minutes pass
// with nobody checked in, on Appt. Book and on Home.
test('"No-show?" shows only on a booked visit not checked in, once the grace minutes pass', () => {
  const { mayBeNoShow } = lift(['mayBeNoShow']);
  const start = Date.parse('2026-12-02T15:00:00Z');
  const a = { status: 'booked', checkedInAt: null, startsAt: new Date(start).toISOString() };
  const at = (min) => start + min * 60000;
  assert.equal(mayBeNoShow(a, at(20), 20), true);
  assert.equal(mayBeNoShow(a, at(19), 20), false);
  assert.equal(mayBeNoShow({ ...a, checkedInAt: '2026-12-02T15:05:00Z' }, at(40), 20), false);
  for (const status of ['completed', 'cancelled', 'no_show']) assert.equal(mayBeNoShow({ ...a, status }, at(40), 20), false, status);
  assert.match(body('dayCard'), /mayBeNoShow\(a, Date\.now\(\), diaryNoShowAfter\)/);
  assert.match(body('dayCard'), /No-show\?/);
  assert.ok(es('No-show?'));
  assert.ok(es('Is this a no-show?'));
  // Home: today's visits that may be no-shows, above Coming up, each opening its ticket.
  assert.match(body('upcomingHtml'), /h\.noShows/);
  assert.match(html, /closest\('\.coming button\[data-date\], \.ns-list button\[data-date\]'\)/);
  // The ticket says it over the buttons that answer it.
  assert.ok(html.includes('Not checked in yet, past the grace minutes. Mark a no-show if they did not come.'));
  assert.ok(es('Not checked in yet, past the grace minutes. Mark a no-show if they did not come.'));
  // The count line and the Week grid say it too.
  assert.match(body('renderDiary'), /may be no-show/);
  assert.match(body('renderWeekGrid'), /mayBeNoShow\(a, Date\.now\(\)/);
});

// The profile's Payments card (RJ for Luis, 2026-12-05): the saved card, the
// name on it, and Remove card under it, which asks first and is said in
// Spanish too.
test('Payments shows the saved card and its name, with Remove card under it', () => {
  const { pxCardHtml } = lift(['pxCardHtml'], `
    const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]);
    const ic = () => '';
    ${body('cardLabel')}
    const CARD_BRANDS = { visa: 'Visa' };`);
  const out = pxCardHtml({ brand: 'visa', last4: '4242', expMonth: 8, expYear: 2030, name: 'Luis Lara' });
  assert.match(out, /Visa •••• 4242/);
  assert.match(out, /Exp 08\/30/);
  assert.match(out, /Luis Lara/);
  assert.match(out, /data-card-remove/);
  assert.match(out, /Remove card/);
  assert.equal(pxCardHtml(null), '', 'nothing when no card is saved');
  assert.doesNotMatch(pxCardHtml({ brand: 'visa', last4: '4242', expMonth: 8, expYear: 2030, name: null }), /null/);
  assert.match(body('removeSavedCard'), /confirm\(/, 'it asks first');
  assert.match(body('removeSavedCard'), /op: 'removeCard'/);
  for (const en of ['Remove card', 'Name on card']) assert.ok(dict.I18N_ES[en], `${en} has Spanish`);
});
