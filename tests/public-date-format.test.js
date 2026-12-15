/**
 * The public pages' Soonest Opening asks /api/availability for dates written
 * YYYY-MM-DD, whatever the visitor's browser makes of en-CA (Boss,
 * 2026-12-15, after Sydaria's Safari wrote 12/14/2026 in the console). Each
 * page reads the date part by part, on the Gregorian calendar. A design
 * export brings the old line back: this fails until it is re-applied.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const PAGES = ['index', 'hair-color-valrico', 'hair-treatments-valrico', 'haircuts-valrico', 'hair-styling-valrico',
  'hair-salon-riverview', 'hair-salon-brandon', 'hair-salon-fishhawk', 'scalp-analysis-valrico', 'pricing'];
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const fn = (src, name) => {
  const at = src.indexOf(`function ${name}(`);
  assert.ok(at >= 0, `${name} is there`);
  return src.slice(at, src.indexOf('\n  }\n', at) + 5);
};

for (const page of PAGES) {
  test(`${page}: dates are read part by part`, () => {
    const html = read(`${page}.html`);
    assert.ok(!html.includes('en-CA'), 'nothing trusts en-CA');
    const at = html.indexOf('<script id="ss-earliest">');
    const src = html.slice(at, html.indexOf('</script>', at));
    const seen = [];
    class Odd {
      constructor(locale, opts) { seen.push(opts); this.real = new Intl.DateTimeFormat(locale, opts); }
      format() { return '12/14/2026'; }
      formatToParts(d) { return this.real.formatToParts(d); }
    }
    const ymd = new Function('Intl', 'TZ', `${fn(src, 'ymd')}\nreturn ymd;`)({ DateTimeFormat: Odd }, 'America/New_York');
    // 11:30 PM in Valrico is already the next day in London.
    assert.equal(ymd(new Date('2026-12-15T04:30:00Z')), '2026-12-14');
    assert.equal(ymd(new Date('2027-01-05T15:00:00Z')), '2027-01-05');
    assert.equal(seen[0].calendar, 'gregory');
    assert.match(src, /function day\(offset\) \{ return ymd\(new Date\(Date\.now\(\) \+ offset \* 864e5\)\); \}/);
    assert.match(src, /var at = new Date\(v\.start\), d = ymd\(at\);/);
  });
}

test("the console's dates are on the Gregorian calendar too", () => {
  const html = read('staff/index.html');
  const at = html.indexOf('function ymdIn(');
  assert.ok(html.slice(at, html.indexOf('\n}\n', at)).includes("calendar: 'gregory'"));
});
