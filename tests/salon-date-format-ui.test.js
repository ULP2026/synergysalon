/**
 * The salon's date is always YYYY-MM-DD, whatever the browser's date format
 * (2026-12-14, Sydaria's Mac in Safari: Appt. Book said "Couldn't load this
 * day. Date must be a date like 2026-10-01."). The console wrote today's date
 * with toLocaleDateString('en-CA') and trusted it to come out as 2026-12-14;
 * a browser that writes en-CA another way sent the server "12/14/2026". The
 * date is now read part by part (formatToParts), which does not depend on
 * the order or the separators a browser picks.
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

// A browser that writes every en-CA date as 12/14/2026 (month first, slashes),
// but whose parts are still labelled by type, as Intl promises.
const PARTS = [
  { type: 'month', value: '12' }, { type: 'literal', value: '/' },
  { type: 'day', value: '14' }, { type: 'literal', value: '/' },
  { type: 'year', value: '2026' },
];
class OddFormat {
  format() { return '12/14/2026'; }
  formatToParts() { return PARTS; }
}
const OddIntl = { DateTimeFormat: OddFormat };
class OddDate extends Date {
  toLocaleDateString() { return '12/14/2026'; }
}
const me = { salon: { timezone: 'America/New_York' } };

const load = (names) => new Function('Intl', 'Date', 'me',
  `${names.map(body).join('\n')}; return { ${names.join(', ')} };`)(OddIntl, OddDate, me);

test("today's date reaches the server as 2026-12-14 in a browser that writes 12/14/2026", () => {
  const { salonToday } = load(['ymdIn', 'salonToday']);
  assert.equal(salonToday(), '2026-12-14');
});

test("an instant's salon date does too", () => {
  const { minutesDate } = load(['ymdIn', 'minutesDate']);
  assert.equal(minutesDate('2026-12-14T15:00:00Z'), '2026-12-14');
});

test('nothing in the console trusts en-CA to write the date any more', () => {
  const script = html.slice(html.indexOf('<script type="module"'));
  assert.doesNotMatch(script, /toLocaleDateString\('en-CA'/);
  assert.doesNotMatch(script, /DateTimeFormat\('en-CA'[^)]*\)\s*\.format\(/s);
});
