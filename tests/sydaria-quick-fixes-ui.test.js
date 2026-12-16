/**
 * Sydaria's quick fixes (her DM, 2026-12-15, from Dina's training call):
 * the Activity title and filters stay in view, the calendar dropdown says
 * Mine and Everyone's, scrolling never changes a number, services are found
 * by typing, and Karen offers only the add-ons there is time for.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const html = readFileSync(new URL('../staff/index.html', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const body = (name) => {
  const at = html.search(new RegExp(`(?:async )?function ${name}\\(`));
  assert.ok(at >= 0, `${name} is in the page`);
  return html.slice(at, html.indexOf('\n}\n', at) + 3);
};
const decl = (name) => {
  const at = html.indexOf(`const ${name} = `);
  assert.ok(at >= 0, `${name} is in the page`);
  const rest = html.slice(at);
  const first = rest.slice(0, rest.indexOf('\n'));
  if (!/[[{]$/.test(first)) return first;
  const m = rest.match(/\n[\]}];/);
  return rest.slice(0, m.index + m[0].length);
};

test('the Activity title and filters stay at the top as the list scrolls', () => {
  const rule = html.match(/\n {2}\.tl-head \{[^}]*\}/)[0];
  assert.match(rule, /position: sticky/);
  // A sticky part stops at its scroller's padding, so it is pulled up by that
  // padding (22px) to sit on the panel's very edge; on a phone there is none.
  assert.match(rule, /top: -22px; z-index: 2; margin: -22px/);
  assert.match(html, /\n {4}\.tl-head \{ top: 0;/);
  assert.match(html, /\.px-right \{ padding: 18px 18px 0; min-height: auto; \}/, 'or it lets go a screen down on a phone');
  assert.match(rule, /background: var\(--card\)/, 'the rows pass behind it');
});

test("the calendar dropdown says Mine and Everyone's, in Spanish too", () => {
  const see = body('paintSee');
  assert.ok(see.includes("['mine', 'Mine']"));
  assert.ok(see.includes("['all', 'Everyone’s']"));
  assert.ok(html.includes("'Mine': "));
  assert.ok(html.includes("'Everyone’s': "));
});

test('scrolling over a number box never changes it', () => {
  const at = html.indexOf("document.addEventListener('wheel'");
  assert.ok(at > 0, 'one listener for every number box');
  const on = html.slice(at, html.indexOf('\n', html.indexOf('}, {', at)));
  assert.match(on, /type === 'number'/);
  assert.match(on, /blur\(\)/);
  assert.match(on, /capture: true/);
  // The little arrows step a price by a cent: no use, and the same slip.
  assert.match(html, /input\[type="number"\]\[step="0\.01"\]::-webkit-inner-spin-button/);
});

const svc = (name, category) => ({ name, slug: name.toLowerCase().replace(/[^a-z0-9]+/g, '-'), category });
const MENU = [
  svc('Balayage', 'color'), svc('Single Process Color', 'color'), svc('Partial Highlights', 'color'), svc('Gloss or Toner', 'color'),
  svc('Corrective Color', 'color'), svc('K18/Olaplex Treatment', 'treatments'), svc('Condition Treatment', 'treatments'), svc('Perm', 'treatments'),
  svc("Women's Cut", 'cuts'), svc("Men's Cut", 'cuts'), svc("Kids' Cut", 'cuts'), svc('Bang Trim', 'cuts'),
  svc('Blowout & Styling', 'styling'), svc('Consultation', 'styling'), svc('Eyebrow Wax', 'skin'), svc('Cut Crease Lesson', 'other'),
];
const find = () => {
  const { findServices } = new Function(`
    ${decl('BOOK_KINDS')}
    ${decl('bookKindOf')}
    ${decl('bookKindLabel')}
    ${decl('KAREN_KINDS')}
    ${body('kNear')}
    ${decl('kClose')}
    ${body('findServices')}
    return { findServices };`)();
  return (q) => findServices(MENU, q).map((s) => s.name);
};
const CUTS = ["Women's Cut", "Men's Cut", "Kids' Cut", 'Bang Trim'];

test('typing "cuts" puts every cut on top, from the first letters', () => {
  const f = find();
  for (const q of ['cuts', 'cut', 'cu', 'Cuts ']) assert.deepEqual(f(q).slice(0, 4), CUTS, q);
  assert.ok(!f('cuts').includes('Balayage'));
  assert.deepEqual(f('haircut'), CUTS, 'the word people use for it');
});

test('a service is found by any word of its name, apostrophe or not, slips read through', () => {
  const f = find();
  for (const q of ["women's", 'womens', 'women', "women's cut", 'womens cut', 'cut women']) assert.deepEqual(f(q), ["Women's Cut"], q);
  assert.deepEqual(f('olap'), ['K18/Olaplex Treatment']);
  assert.deepEqual(f('highlights'), ['Partial Highlights']);
  assert.deepEqual(f('balyage'), ['Balayage']);
  assert.deepEqual(f('color').slice(0, 5), MENU.slice(0, 5).map((s) => s.name));
  assert.deepEqual(f('zzzz'), []);
  assert.deepEqual(f(''), MENU.map((s) => s.name), 'nothing typed: the whole list');
});

test('Book Appointment finds its service by typing, by mouse and by keyboard', () => {
  assert.ok(!html.includes('bookSvcSel'), 'the old list is gone everywhere');
  assert.match(html, /id="bookSvcFind"[^>]*role="combobox"/);
  assert.match(html, /id="bookSvcList" role="listbox"/);
  assert.ok(body('paintBookSvcList').includes('findServices(bookAddable()'), 'only what can join the visit');
  for (const k of ['ArrowDown', 'ArrowUp', 'Enter', 'Escape']) assert.ok(body('bookSvcKey').includes(`'${k}'`), k);
});

test('Karen asks which add-ons fit once the day is known, and says so when one does not', () => {
  const fit = body('kFitting');
  assert.match(fit, /if \(!karen\.date \|\| !can\.length\) return null;/, 'no day yet: nothing to leave out');
  assert.match(fit, /fits: can\.map/);
  assert.match(fit, /catch/, 'the diary out of reach never stops a booking');
  const extras = body('kAskExtras');
  assert.match(extras, /await kFitting\(/);
  assert.match(extras, /if \(run !== karenRun\) return/);
  assert.match(extras, /Find a time for both/);
});
