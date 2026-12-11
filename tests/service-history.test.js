// The client profile's History (RJ, 2026-12-11, from Envision's History
// tab): every service the client has had, one row a service, newest
// first, with the stylist and the price. Cancelled visits, no-shows and
// visits still to come are left out; an unpriced service has no price,
// never a guessed one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { serviceHistory } from '../api/_lib/visit.js';

const NOW = new Date('2026-12-11T15:00:00Z');
const at = (iso) => new Date(iso);

test('one row a service, newest first, past kept visits only', () => {
  const rows = serviceHistory([
    { ref: 'FUT', starts_at: at('2026-12-20T15:00:00Z'), status: 'booked', stylist: 'Dina Lara', service: 'Women\'s Cut', lines: null, price_cents: 6200 },
    { ref: 'CAN', starts_at: at('2026-11-01T15:00:00Z'), status: 'cancelled', stylist: 'Dina Lara', service: 'Color', lines: null, price_cents: 6900 },
    { ref: 'NOS', starts_at: at('2026-10-01T15:00:00Z'), status: 'no_show', stylist: 'Dina Lara', service: 'Color', lines: null, price_cents: 6900 },
    { ref: 'TWO', starts_at: at('2026-11-20T15:00:00Z'), status: 'completed', stylist: 'Dina Lara', service: 'Single Process Color + Women\'s Cut',
      lines: [{ name: 'Single Process Color', priceCents: 6900 }, { name: 'Women\'s Cut', priceCents: 6200 }], price_cents: 13100 },
    { ref: 'OLD', starts_at: at('2026-09-24T15:00:00Z'), status: 'booked', stylist: 'Tami Vomaro', service: 'Gloss or Toner', lines: null, price_cents: null },
  ], NOW);
  assert.deepEqual(rows.map((r) => [r.ref, r.service, r.stylist, r.priceCents]), [
    ['TWO', 'Single Process Color', 'Dina Lara', 6900],
    ['TWO', 'Women\'s Cut', 'Dina Lara', 6200],
    ['OLD', 'Gloss or Toner', 'Tami Vomaro', null],
  ]);
  assert.equal(rows[0].startsAt, '2026-11-20T15:00:00.000Z');
});

test('a visit from before itemizing is one row at its total, never split', () => {
  const rows = serviceHistory([
    { ref: 'PRE', starts_at: at('2026-10-22T15:00:00Z'), status: 'completed', stylist: 'Dina Lara', service: 'Color + Women\'s Cut', lines: null, price_cents: 13100 },
  ], NOW);
  assert.deepEqual(rows.map((r) => [r.service, r.priceCents]), [['Color + Women\'s Cut', 13100]]);
});

test('the profile shows History with date, service, stylist and price, each row opening its ticket', () => {
  const html = readFileSync(new URL('../staff/index.html', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.match(html, /function pxHistoryHtml\(/);
  assert.match(html, /<h3>History<\/h3>/);
  assert.match(html, /<th>Date<\/th><th>Service<\/th><th>Stylist<\/th><th class="num">Price<\/th>/);
  assert.match(html, /pxHistoryHtml\(person\.history/);
  assert.match(html, /data-ticket="\$\{esc\(h\.ref\)\}"/);
  const src = readFileSync(new URL('../api/staff/_routes/contacts.js', import.meta.url), 'utf8');
  assert.match(src, /history: serviceHistory\(appts/);
});
