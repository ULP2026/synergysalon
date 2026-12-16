/**
 * The notes pencils and the Formula button in the console (Sydaria,
 * 2026-12-15). One window, `#memoDlg`, edits the visit's note, the client's
 * notes and their formula, wherever each is shown. What the server does with
 * them is in notes-and-formula.integration.test.js.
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
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
const ic = (n) => `[${n}]`;

test('the ticket has a pencil beside Notes and a Formula button, once it is loaded', () => {
  const rows = new Function('esc', 'ic', `${body('memoPen')}${body('ticketNoteRows')}return ticketNoteRows;`)(esc, ic);
  const t = { ref: 'ZZ1', notes: 'Services: Cut\nBring <photos>', noteText: 'Bring <photos>', contactId: 'c1', hasFormula: true };
  const out = rows(t);
  assert.match(out, /Bring &lt;photos>/, 'what was typed is text, never markup');
  assert.match(out, /data-memo="visit"[^>]*aria-label="Edit the note"/);
  assert.match(out, /data-memo="formula"[^>]*>[^<]*Formula</);
  assert.match(rows({ ...t, hasFormula: false }), /Add formula/);
  assert.match(rows({ ...t, notes: '', noteText: '' }), /aria-label="Add a note"/);
  assert.doesNotMatch(rows({ ...t, contactId: null }), /data-memo="formula"/, 'no client, no formula');
  // The day's own copy, shown while the ticket loads, has no text to edit from.
  const early = rows({ ref: 'ZZ1', notes: 'Bring photos', contactId: 'c1' });
  assert.doesNotMatch(early, /data-memo/);
});

test('the profile and Book Appointment show and edit the notes and the formula', () => {
  const cards = new Function('esc', 'ic', `${body('memoPen')}${body('clientTextHtml')}return clientTextHtml;`)(esc, ic);
  const out = cards({ formula: '6N + 7N <20 vol>', notes: 'Tea' }, 'formula');
  assert.match(out, /6N \+ 7N &lt;20 vol>/);
  assert.match(out, /data-no-i18n/, 'never translated');
  assert.match(cards({ formula: '' }, 'formula'), /No formula yet/);
  const profile = body('renderPerson');
  assert.match(profile, /clientTextHtml\(c, 'formula'\)/);
  assert.match(profile, /memoPen\('notes'/);
  const booking = body('paintBookCli');
  assert.match(booking, /clientTextHtml\(d\.contact, 'formula'\)/);
  assert.match(booking, /memoPen\('notes'/);
});

test('what is typed is never lost to a stray click, Esc, or somebody else saving first', () => {
  const save = body('saveMemo');
  assert.match(save, /TEXT_CHANGED/);
  assert.match(save, /memo\.was = err\.data\.now/, 'and Save again is a choice made knowing theirs');
  assert.match(html, /\$\('memoDlg'\)\.addEventListener\('cancel', memoGuard, true\)/);
  assert.match(html, /\$\('memoDlg'\)\.addEventListener\('click', memoGuard, true\)/);
  for (const es of ['Formula', 'Add formula', 'Edit the note', 'Add a note', 'No formula yet.', 'Edit notes']) {
    assert.ok(html.includes(`'${es}': '`), `${es} in Spanish`);
  }
});
