// Sydaria's list (2026-12-12), items 5 and 6, asked for by RJ: the ticket
// has no Delete Ticket (Cancel Appt. stays), shows the client's History, and
// the ticket and Appt. Book's day cards say New client or Returning.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../staff/index.html', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const fn = (name) => {
  const i = html.indexOf(`function ${name}(`);
  assert.ok(i >= 0, name);
  return html.slice(i, html.indexOf('\n}\n', i));
};
const dlg = html.slice(html.indexOf('<dialog id="apptDlg"'), html.indexOf('</dialog>', html.indexOf('<dialog id="apptDlg"')));

test('no Delete Ticket on the ticket; Cancel Appt. stays', () => {
  assert.ok(!html.includes('data-ad="delete"'), 'no delete button anywhere');
  assert.ok(!/Delete Ticket<\/button>/.test(html));
  assert.match(fn('paintTicket'), /b\('cancel', 'Cancel Appt\.'\)/);
});

test("the ticket shows the client's History from their profile", () => {
  assert.match(dlg, /id="adHist"/);
  assert.match(fn('paintTicketHistory'), /\/api\/staff\/contacts\?id=/);
  assert.match(fn('paintTicketHistory'), /pxHistoryHtml\(/);
  assert.match(fn('paintTicket'), /paintTicketHistory\(a\)/);
});

test('New client or Returning on the ticket and the day card', () => {
  assert.match(fn('clientTag'), /firstVisit/);
  assert.match(fn('clientTag'), /New client/);
  assert.match(fn('clientTag'), /Returning/);
  assert.match(fn('paintTicket'), /clientTag\(a/);
  assert.match(fn('dayCard'), /clientTag\(a/);
});
