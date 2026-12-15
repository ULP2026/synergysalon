/**
 * The client profile's Payments section names a card saved on their next
 * visit (2026-12-11, RJ), from contactDetail's `visitCard`, only when the
 * client has no card of their own. Read from the console's source.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const html = fs.readFileSync(new URL('../staff/index.html', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

test('the profile shows a card saved on an upcoming visit', () => {
  const at = html.indexOf('function pxVisitCardHtml(');
  assert.ok(at > 0, 'pxVisitCardHtml is defined');
  const fn = html.slice(at, html.indexOf('\n}\n', at));
  // Shown only with no card of the client's own.
  assert.match(fn, /if \(card \|\| !vc\) return ''/);
  assert.ok(fn.includes('Card saved on their upcoming visit'), 'says where the card is');
  // A past visit's card shows too, saying which visit (RJ, 2026-12-15).
  assert.ok(fn.includes('vc.upcoming'), 'upcoming or not');
  assert.ok(fn.includes('Card saved at a visit'), 'a past visit says so');
  // The name on the card, as the client's own card shows it.
  assert.ok(fn.includes('Name on card: <span data-no-i18n>${esc(vc.name)}</span>'), 'the name on the card');
  assert.ok(fn.includes('dateLabel(minutesDate(vc.startsAt))'), 'the visit day on the salon clock');
  assert.ok(fn.includes('cardLabel(vc)'), 'brand and last 4 as the saved card shows them');
  // Wired into Payments, right after the client's own card.
  assert.ok(html.includes('${pxCardHtml(c.card)}\n      ${pxVisitCardHtml(c.card, c.visitCard)}'));
  // Its Spanish.
  assert.ok(html.includes("'Card saved on their upcoming visit': "));
  assert.ok(html.includes("'Card saved at a visit': "));
});
