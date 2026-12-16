// Book Appointment is one window (RJ, 2026-12-11, from Envision's Book
// Appointment), in place of the five steps of 2026-10-23.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../staff/index.html', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const dlg = html.slice(html.indexOf('<dialog id="bookDlg"'), html.indexOf('</dialog>', html.indexOf('<dialog id="bookDlg"')));
const fn = (name) => {
  const i = html.indexOf(`function ${name}(`);
  assert.ok(i >= 0, name);
  return html.slice(i, html.indexOf('\n}\n', i));
};

test('one page: the fields, the buttons, and the client tabs', () => {
  for (const id of ['bookDate', 'bookTime', 'bookStylist', 'bookName', 'bookPhone', 'bookEmail', 'bookSvcFind',
    'bookIni', 'bookProc', 'bookComp', 'bookNotes', 'bookPrice', 'bookCof', 'bookSubmit', 'bookMore', 'bookBy']) {
    assert.ok(dlg.includes(`id="${id}"`), id);
  }
  for (const tab of ['appt', 'appts', 'history', 'notes']) assert.ok(dlg.includes(`data-ba-tab="${tab}"`), tab);
  assert.match(dlg, />Book Appointment</);
  assert.match(dlg, />Book &amp; Continue</);
  // The steps are gone, all of them.
  for (const gone of ['BOOK_STEPS', 'bookGo(', 'bookNext']) assert.ok(!html.includes(gone), gone);
  assert.ok(!dlg.includes('data-step='), 'no step panes in the window');
});

test('the client tabs open only once a client is picked, and read their profile', () => {
  assert.match(fn('linkBookContact'), /bookCliTabs\(\)/);
  assert.match(fn('bookCliTabs'), /b\.disabled = !on/);
  assert.match(fn('paintBookCli'), /\/api\/staff\/contacts\?id=/);
  assert.match(fn('paintBookCli'), /pxHistoryHtml\(d\.history \|\| \[\], \{ plain: true \}\)/);
});

test('typed Initial, Process and Complete go to the times and the booking', () => {
  assert.match(fn('bookMonthDays'), /initial: t\.initial, process: t\.process, complete: t\.complete/);
  assert.match(fn('bookNow'), /timing: \{ initial: t\.initial, process: t\.process, complete: t\.complete \}/);
  // Untouched, nothing is sent: the stylist's own figures apply on the server.
  assert.match(fn('bookTiming'), /if \(!bookTyped\) return null;/);
  // A new stylist or service puts the stylist's own times back.
  assert.match(fn('bookChanged'), /if \(minutes\) bookTyped = false;/);
});

test('Enter in a box books nothing; Book & Continue keeps the client', () => {
  assert.match(html, /\$\('bookForm'\)\.onsubmit = \(e\) => \{ e\.preventDefault\(\); \};/);
  assert.match(fn('bookNow'), /if \(more\) \{/);
  assert.ok(!/linkBookContact\(null\)/.test(fn('bookNow')), 'the client stays');
});

// Chief, 2026-12-11: the tick reads one stylist's fee to one client; it must
// not carry over to another stylist or another client and be saved against a
// fee that client never heard.
test('the card consent tick clears when the stylist or the client changes', () => {
  assert.match(fn('bookCofUnconfirm'), /\$\('bookCofOk'\)\.checked = false;/);
  const link = fn('linkBookContact');
  assert.ok(link.indexOf('bookCofUnconfirm()') >= 0, 'cleared on a new client');
  assert.ok(link.indexOf('bookCofUnconfirm()') < link.indexOf('paintBookCof()'), 'cleared before the box is redrawn');
  const at = html.indexOf("$('bookStylist').onchange = () => {");
  const sty = html.slice(at, html.indexOf('\n};\n', at));
  assert.ok(sty.indexOf('bookCofUnconfirm()') >= 0, 'cleared on a new stylist');
  assert.ok(sty.indexOf('bookCofUnconfirm()') < sty.indexOf('bookChanged()'), 'cleared before the box is redrawn');
  // bookChanged redraws through paintBook, which repaints the card box.
  assert.match(fn('paintBook'), /paintBookCof\(\)/);
});
