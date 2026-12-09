/**
 * Karen in the app, booking steps (Sydaria, 2026-12-09): "book an
 * appointment for RJ at 9 on Thursday the 10th for a mens cut". Karen took
 * the Men's Cut, asked "anything else in the same visit, or just Men's
 * Cut?", and "just cut" was read as wanting another Cuts service ("And
 * which cuts service with it?"); "just the mens cut" was then "not sure I
 * followed", because Men's Cut was already on the visit and so not in that
 * list. A reply that keeps the visit as it is must end the question.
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
const decl = (name) => {
  const at = html.indexOf(`const ${name} = `);
  assert.ok(at >= 0, `${name} is in the page`);
  const rest = html.slice(at);
  const first = rest.slice(0, rest.indexOf('\n')).trimEnd();
  // One line, or a list or object that closes on a line of its own.
  if (!/[[{]$/.test(first)) return first;
  const m = rest.match(/\r?\n[\]}];/);
  return rest.slice(0, m.index + m[0].length);
};
const { kClean, kJustThis } = new Function(`
  ${decl('KAREN_FIXES')}
  ${decl('KAREN_KINDS')}
  ${body('kClean')}
  ${body('kNear')}
  ${decl('kClose')}
  ${decl('kNorm')}
  ${body('kFindServices')}
  ${body('kJustThis')}
  return { kClean, kJustThis };`)();

const svc = (name, category = 'cuts') => ({ name, slug: name.toLowerCase().replace(/[^a-z]+/g, '-'), category });
const have = [svc("Men's Cut")];
const can = [svc("Women's Cut"), svc("Kids' Cut"), svc('Bang Trim'), svc('Gloss or Toner', 'color')];
const just = (typed) => kJustThis(kClean(typed), have, can);

test('"just cut", "just the mens cut" and the like keep the visit as it is', () => {
  for (const t of ['just cut', 'Just the mens cut', "only the men's cut", 'mens cut', 'just cut please', 'just that', 'only mens'])
    assert.equal(just(t), true, t);
});

test('a reply that adds or names another service is not "just this"', () => {
  for (const t of ['add a gloss', 'and a bang trim', 'just a gloss', 'a bang trim too', 'kids cut', 'also a womens cut', 'another cut'])
    assert.equal(just(t), false, t);
});

test('both questions check "just this" before reading a new service or kind', () => {
  const extras = body('kAskExtras');
  const last = extras.lastIndexOf('kJustThis(');
  assert.ok(last > 0 && last < extras.indexOf('kFindServices(t, can)'), 'anything else?: kJustThis first');
  const which = extras.slice(extras.indexOf('which ${esc(bookKindLabel(k)'), extras.indexOf("'extras');"));
  assert.match(which, /kJustThis\(/, 'which cuts service with it?: a reply keeping the visit ends the question');
});
