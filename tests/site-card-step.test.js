/**
 * The website's card step (card on file), read from the nine pages as they
 * are served. The booking adapter lives in each page's static head, because a
 * script inside the design export's template never runs; it is one block,
 * applied by scripts/card-step-adapter.mjs, so it must be identical on every
 * page and must never end up inside a template (an export would drop it).
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';

const ROOT = new URL('../', import.meta.url);
const PAGES = [
  'hair-color-valrico.html', 'hair-salon-brandon.html', 'hair-salon-fishhawk.html',
  'hair-salon-riverview.html', 'hair-styling-valrico.html', 'hair-treatments-valrico.html',
  'haircuts-valrico.html', 'index.html', 'scalp-analysis-valrico.html',
];
const START = '// ss-card-step:start';
const END = '// ss-card-step:end';
const HOOK = 'if (cardStep(res.ok, d)) return;';
const CARD_DOWN = 'Online booking is unavailable right now. Please call 813.654.2055.';

const read = (name) => readFileSync(new URL(name, ROOT), 'utf8').replace(/\r\n/g, '\n');

/** The booking adapter: the static script that starts with its own guard. */
function adapter(html) {
  const at = html.indexOf('if (window.__ssBooking) return;');
  assert.ok(at > 0, 'the page has the booking adapter');
  const start = html.lastIndexOf('<script>', at);
  const end = html.indexOf('</script>', at);
  return html.slice(start, end);
}

/** The design export's template, which a script inside never runs. */
function template(html) {
  const open = '<script type="__bundler/template">';
  const at = html.indexOf(open);
  if (at < 0) return '';
  return html.slice(at, html.indexOf('</script>', at + open.length));
}

test('the nine pages with the popup are exactly these', () => {
  const found = readdirSync(ROOT).filter((f) => f.endsWith('.html') && read(f).includes('ss-bk-confirm')).sort();
  assert.deepEqual(found, [...PAGES].sort());
});

test('all nine pages carry one identical adapter, card step included', () => {
  const blocks = PAGES.map((p) => adapter(read(p)));
  for (let i = 1; i < blocks.length; i += 1) {
    assert.equal(blocks[i], blocks[0], `${PAGES[i]} has the same adapter as ${PAGES[0]}`);
  }
  const a = blocks[0];
  assert.equal(a.split(START).length, 2, 'the card step block is there once');
  assert.equal(a.split(END).length, 2);
  assert.ok(a.indexOf(START) < a.indexOf(END));
  assert.equal(a.split(HOOK).length, 2, 'send() hands the reply to the card step once');
});

test('the card step follows cardUrl, says to call on card_unavailable, and puts the consent line back', () => {
  const a = adapter(read('index.html'));
  const block = a.slice(a.indexOf(START), a.indexOf(END));
  assert.ok(block.includes('ss-bk-consent'), 'the consent line');
  assert.ok(block.includes('d.cardUrl'), 'reads the card step from the reply');
  assert.ok(block.includes('window.location.href = d.cardUrl'), 'and goes there');
  assert.ok(block.includes("'card_unavailable'"));
  assert.ok(block.includes(CARD_DOWN));
  assert.ok(block.includes('cardPolicy'), 'the policy comes from /api/services');
  // Each stylist's own fee (Luis, 2026-12-01): their words when they have their own.
  // First available: once the server has booked someone, that stylist's own
  // words (review, 2026-12-02), from any reply, keystroke saves included.
  assert.ok(block.includes('cardPolicy.consentBy[stylistSlug() || bookedSlug]'), "the chosen or booked stylist's own words");
  const sendFn = a.slice(a.indexOf('function send(complete, snap)'), a.indexOf('function later()'));
  assert.ok(sendFn.indexOf('bookedSlug = res.d.stylistSlug') > 0
    && sendFn.indexOf('bookedSlug = res.d.stylistSlug') < sendFn.indexOf('if (!complete) return;'), 'noted before the early return');
  assert.ok(block.includes('setInterval'), 'redrawn whenever the template drops it');
  // The hook runs before the popup is answered, so a held booking gets no
  // confetti: answering is what makes the popup say "booked".
  const send = a.slice(a.indexOf('function send(complete, snap)'), a.indexOf('function later()'));
  assert.ok(send.indexOf(HOOK) > 0 && send.indexOf(HOOK) < send.indexOf('answer(res.ok ?'), 'checked before answering');
});

test('no page has the consent line inside its template', () => {
  for (const p of PAGES) {
    const t = template(read(p));
    assert.ok(t.length > 1000, `${p} has its template`);
    assert.ok(!t.includes('ss-bk-consent'), `${p}: not in the template`);
    assert.ok(!t.includes('ss-card-step'), `${p}: nor the card step`);
  }
});

test('no page brings back the old booking widget', () => {
  for (const p of PAGES) assert.ok(!read(p).includes('leadconnectorhq'), p);
});

test('the manage page offers the card step and names the salon, never Karen', () => {
  const html = read('appointment.html');
  for (const action of ["'card'", "'card-code'", "'card-verify'", "'card-use'"]) {
    assert.ok(html.includes(action), `posts ${action}`);
  }
  assert.ok(html.includes('Use my card on file'));
  assert.ok(html.includes('Add a new card'));
  assert.ok(html.includes('813.654.2055'));
  // A link is sent with card-use only once the server called it good: an
  // expired one would refuse a card the guest has just proved with a code.
  // Only a link of the saved scope: one that only adds a new card never
  // offers the card on file (desk-card.integration.test.js).
  assert.ok(html.includes("linkOk = Boolean(link && d.linkValid === true && d.linkScope === 'saved')"));
  assert.ok(html.includes('!appt.canUseSavedCard || newOnly'));
  assert.ok(html.includes("linkOk ? { action: 'card-use', c: link } : { action: 'card-use' }"));
  assert.ok(!html.includes("link ? { action: 'card-use'"), 'never just because the address had one');
});

test('the manage page offers no move or cancel on a visit the salon already marked (2026-12-16)', () => {
  const html = read('appointment.html');
  assert.ok(html.includes("var closed = !off && !past && appt.status !== 'booked';"));
  assert.ok(html.includes("$('actions').classList.toggle('hidden', off || past || closed);"));
  assert.ok(html.includes("closed ? 'Closed'"), 'and does not call it Booked');
});

test('the card form opens inside the popup, and the page is only the fallback (2026-12-11)', () => {
  const a = adapter(read('index.html'));
  const block = a.slice(a.indexOf(START), a.indexOf(END));
  // The embedded Checkout, asked of the manage API with the booking's own link.
  assert.ok(block.includes("action: 'card-inline'"), 'asks for the embedded form');
  assert.ok(block.includes('https://js.stripe.com/v3/'), "loads Stripe.js from Stripe's own address");
  assert.ok(block.includes('initEmbeddedCheckout'), 'mounts the embedded Checkout');
  assert.ok(block.includes('onComplete'), 'learns when the card is saved');
  // Confirmed by the same return the page uses, then the popup is answered,
  // so the confetti and "You're booked!" come only with a saved card.
  assert.ok(block.includes("'&card=saved&cs='"), 'confirms through the manage API');
  assert.ok(block.includes('cardSaved'), 'and waits for the card to be saved');
  assert.ok(/answer\(\{ ok: true, ref: d\.ref/.test(block), 'then answers the popup as booked');
  // Anything wrong with the form: the page, as before.
  assert.ok(block.includes('window.location.href = d.cardUrl'), 'the page is still the fallback');
  // The form sits over the popup (the template redraws the popup and drops
  // anything put inside it), and Escape there never closes the popup.
  assert.ok(block.includes("document.body.appendChild"), 'its own layer on the page');
  assert.ok(block.includes("e.key === 'Escape'") && block.includes('stopPropagation'), 'Escape stays with the form');
  // Closing it tells the popup why it is still on step 6, in place of the
  // popup's own 20-second "couldn't reach the salon".
  assert.ok(block.includes('ss-card-close'), 'a way back to the popup');
  assert.ok(block.includes('answer({ ok: false, error: CARD_HELD })'), 'and says the time is held');
});

test('with the policy off the form is offered and can be skipped, and the visit is booked either way (2026-12-17)', () => {
  const a = adapter(read('index.html'));
  const block = a.slice(a.indexOf(START), a.indexOf(END));
  const offer = block.slice(block.indexOf('function cardOffer(d)'), block.indexOf('function cardKept('));
  assert.ok(block.indexOf('d.cardUrl.charAt') < block.indexOf("typeof d.cardOfferUrl === 'string'"), 'a card that is needed comes first');
  assert.ok(offer.includes("action: 'card-offer'"));
  // Booked already: nothing on this road may answer otherwise or leave the page.
  assert.ok(!offer.includes('ok: false'), 'never answered as not booked');
  assert.ok(!offer.includes('toPage') && !offer.includes('location.href ='), 'never sent to the card page, which is for a held time');
  assert.ok(offer.includes('setTimeout(booked, 9000)'), 'nor kept waiting on a slow form');
  assert.ok(/catch\(function \(\) \{ clearTimeout\(slow\); booked\(\); \}\)/.test(offer), 'the form not there: booked');
  assert.ok(block.includes('Save a card for your visit (optional)'));
  assert.equal(block.split("'Skip for now'").length, 3, 'at the top and under the form');
  assert.ok(block.includes('cardLayer.out()'), 'Escape is the same way out');
  // It sits on <body>, whose own font is the browser's serif.
  assert.ok(block.includes('font-family:"Geist Variable",Geist,system-ui,sans-serif'), 'in the salon font');
});

test('the script that writes the card step matches the pages', () => {
  const s = read('scripts/card-step-adapter.mjs');
  const open = 'const BLOCK = `${START}\n';
  const from = s.indexOf(open) + open.length;
  const inScript = s.slice(from, s.indexOf('${END}\n`;', from)).replaceAll('\\\\', '\\');
  const a = adapter(read('index.html'));
  const inPage = a.slice(a.indexOf(START) + START.length + 1, a.lastIndexOf('\n', a.indexOf(END)) + 1);
  assert.equal(inScript, inPage, 'or running it would undo what the pages have');
});
