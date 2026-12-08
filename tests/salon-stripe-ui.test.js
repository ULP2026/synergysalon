/**
 * Settings, Money's Stripe card when the app runs on the salon's own key
 * (2026-12-08, RJ: "Why the Stripe still not integrated?"). It read "Not
 * connected · Coming soon" although cards were saved and charged on that
 * account, because the card only knew Connect. Now it names the account and
 * its mode, offers no Connect or Disconnect (there is nothing to sign in
 * to), and says whether each payment switch is on, so "Connected" is not
 * read as "taking payments". The server side is in
 * salon-stripe.integration.test.js.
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
const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const own = new Function('esc', `${body('ownStripeHtml')}; return ownStripeHtml;`)(esc);
const text = (h) => h.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

const base = { connected: true, direct: true, livemode: true, name: 'ZZ Own Salon', chargesEnabled: true, cardsOn: false, checkoutOn: false };

test('the salon\'s own account reads as connected, live, with no Connect or Disconnect', () => {
  const h = own(base);
  assert.match(text(h), /ZZ Own Salon/);
  assert.match(h, /chip ok">Connected</);
  assert.match(text(h), /Live mode/);
  assert.doesNotMatch(h, /Coming soon|sstGo|sstOff|Connect with/);
});

test('it says whether saved cards and pay at checkout are on', () => {
  const off = text(own(base));
  assert.match(off, /Saved cards and no-show fees:? Off/);
  assert.match(off, /Pay at checkout:? Off/);
  const on = text(own({ ...base, cardsOn: true, checkoutOn: true }));
  assert.match(on, /Saved cards and no-show fees:? On/);
  assert.match(on, /Pay at checkout:? On/);
});

test('test mode, a nameless account, setup left in Stripe, and a refused key', () => {
  assert.match(text(own({ ...base, livemode: false })), /Test mode/);
  assert.match(text(own({ ...base, name: null })), /The salon's Stripe account/);
  assert.match(own({ ...base, chargesEnabled: false }), /Finish setup in Stripe/);
  assert.doesNotMatch(own({ ...base, chargesEnabled: null }), /Finish setup/, 'unknown is not unfinished');
  const bad = own({ ...base, problem: 'Stripe refused the salon\'s Stripe key.' });
  assert.match(bad, /Needs attention/);
  assert.match(text(bad), /Stripe refused the salon&#39;s Stripe key|Stripe refused the salon's Stripe key/);
});

test('the card uses it for the salon\'s own key', () => {
  assert.match(body('paintSalonStripe'), /s\.direct[^\n]*ownStripeHtml\(s\)/);
});
