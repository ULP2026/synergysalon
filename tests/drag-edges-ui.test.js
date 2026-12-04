/**
 * Appt. Book's Day view: dragging an appointment's top or bottom edge to
 * change when it starts or ends (Luis, 2026-11-20, ClickUp 1k58pwrdfee),
 * read from staff/index.html. The server's side, and its refusals, are in
 * resize.integration.test.js; this keeps the page's promises from quietly
 * coming undone in a later edit. Checked in headless Chrome when built.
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

test('a booked card has a handle on each edge; a color has the top on its Start and the bottom on its Finish', () => {
  const card = body('dayCard');
  assert.match(card, /dgEdges\(a, rz\)/);
  assert.match(body('partCard'), /dgEdges\(a, rz\)/);
  const edges = body('dgEdges');
  assert.match(edges, /if \(!canMove\(a\)\) return ''/);
  assert.match(edges, /class="dg-rz top" data-rz="start"/);
  assert.match(edges, /class="dg-rz bot" data-rz="end"/);
  // Plain visit: both edges. Color: the Start's top and the Finish's bottom, nothing on a part in between.
  assert.match(html, /if \(!breaks\.length\) return dayCard\(a, px\(s0\) \+ 1, cardH\(a\.durationMin\), a\.durationMin, \{ top: true, bottom: true \}\)/);
  assert.match(html, /dayCard\(a, px\(s0\) \+ 1, cardH\(at\), at, \{ top: true \}\)/);
  assert.match(html, /partCard\(a, px\(s0 \+ t\) \+ 1, cardH\(a\.durationMin - t\), 'Finish', s0 \+ t, a\.durationMin - t, \{ bottom: true \}\)/);
});

test('pressing an edge resizes rather than moves, in quarter hours, in the card’s own column', () => {
  const down = html.slice(html.indexOf("$('diary').addEventListener('pointerdown'"));
  assert.match(down.slice(0, 1600), /const rz = e\.target\.closest\('\.dg-rz'\)/);
  assert.match(down.slice(0, 1600), /mode: rz \? 'rz' : 'move'/);
  const paint = body('dgRzPaint');
  assert.match(paint, /\/ 15\) \* 15/);
  assert.match(paint, /RZ_MIN/);
  assert.match(body('dgPaintAny'), /dgDrag\.mode === 'rz' \? dgRzPaint/);
});

test('the ghost says when the grid can already tell it will not fit, including running into another visit', () => {
  const why = body('dgRzWhyNot');
  assert.match(why, /already started/);
  assert.match(why, /has passed/);
  assert.match(why, /salonHours/);
  assert.match(why, /Outside their working hours/);
  assert.match(why, /Runs into/);
  // A block or closure drawn on the grid is checked too, the stylist's own or the whole salon's.
  assert.match(why, /\(d\.blocks \|\| \[\]\)\.find\(\(b\) => \(!b\.stylistSlug \|\| b\.stylistSlug === a\.stylistSlug\)/);
  assert.match(why, /Runs into a block/);
});

test('a drop is confirmed, then saved as a resize; the client is asked about only when the start moved', () => {
  const drop = body('dgRzDrop');
  assert.match(drop, /confirmResize\(a, /);
  assert.match(drop, /action: 'resize'/);
  assert.match(drop, /refreshDiary\(\)/);
  const confirm = body('confirmResize');
  assert.match(confirm, /\$\('mvcTitle'\)\.textContent = 'Change appointment time'/);
  assert.match(confirm, /\.mvc-opts'\)\.hidden = !startMoved/);
  // The move window gets its own words back the next time it opens.
  assert.match(body('confirmMove'), /\$\('mvcTitle'\)\.textContent = 'Move appointment'/);
  assert.match(body('confirmMove'), /\.mvc-opts'\)\.hidden = false/);
});

test('the new words have Spanish', () => {
  for (const en of ['Change appointment time', 'Are you sure you want to change this appointment’s time?', 'Just Change the Time', 'Drag an edge to change its time']) {
    assert.ok(html.includes(`'${en}': '`), en);
  }
});
