/**
 * Appt. Book's "whose calendar" dropdown (RJ, 2026-12-15, placed right after
 * the calendar button): Mine by default, each stylist, Everyone’s. It is for
 * whoever sees the whole salon and only filters what they were sent. A
 * stylist sees only their own book (Luis, 2026-12-16): the server sends them
 * one calendar, so it stays hidden, and nothing on the page asks for or
 * draws anybody else's. Read from the console's source, and the pure
 * functions run on sample data.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const html = fs.readFileSync(new URL('../staff/index.html', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

const fnSrc = (name) => {
  const at = html.indexOf(`function ${name}(`);
  assert.ok(at > 0, `${name} is defined`);
  return html.slice(at, html.indexOf('\n}\n', at) + 2);
};

test('the dropdown sits right after the calendar button', () => {
  const pick = html.indexOf('id="pickDay"');
  const see = html.indexOf('id="seeSel"');
  const nav = html.indexOf('<div class="dv-nav">');
  const navEnd = html.indexOf('</div>', html.indexOf('id="dayPicker"'));
  assert.ok(pick > 0 && see > pick, 'after the calendar button');
  assert.ok(see > nav && see < navEnd, 'in the same row as Today and the arrows');
});

test('seeFilter keeps the chosen calendar, and counts only real visits', () => {
  // eslint-disable-next-line no-new-func
  const seeFilter = new Function(`${fnSrc('seeFilter')}; return seeFilter;`)();
  const d = {
    mine: ['dina'],
    appointments: [
      { stylistSlug: 'dina', status: 'booked' },
      { stylistSlug: 'syd', status: 'booked' },
      { stylistSlug: 'dina', status: 'cancelled' },
    ],
    blocks: [{ stylistSlug: null }, { stylistSlug: 'syd' }, { stylistSlug: 'dina' }],
    team: [{ stylistSlug: 'syd' }, { stylistSlug: 'dina' }],
    hours: { dina: [], syd: [] },
    lunch: { dina: [1, 2], syd: [3, 4] },
    weekHours: { dina: {}, syd: {} },
  };
  const mine = seeFilter(d, 'mine');
  assert.deepEqual(mine.appointments.map((a) => a.stylistSlug), ['dina', 'dina']);
  assert.deepEqual(mine.blocks.map((b) => b.stylistSlug), [null, 'dina'], 'salon-wide blocks stay');
  assert.deepEqual(mine.team.map((t) => t.stylistSlug), ['dina']);
  assert.deepEqual(Object.keys(mine.hours), ['dina']);
  assert.deepEqual(Object.keys(mine.weekHours), ['dina']);
  assert.equal(mine.booked, 1);
  const one = seeFilter(d, 's:syd');
  assert.deepEqual(one.team.map((t) => t.stylistSlug), ['syd']);
  assert.equal(one.booked, 1);
  const all = seeFilter(d, 'all');
  assert.deepEqual(all.team.map((t) => t.stylistSlug), ['dina', 'syd'], 'her own column first');
  assert.equal(all.appointments.length, 3);
});

test('the dropdown shows only to somebody with more than one calendar', () => {
  const run = (d) => {
    const els = { seeSel: {}, seeWrap: { hidden: null, classList: { toggle: (c, on) => { if (c === 'hidden') els.seeWrap.hidden = on; } } } };
    // eslint-disable-next-line no-new-func
    const see = new Function('$', 'esc', `let seeCal = 'all'; ${fnSrc('paintSee')}; return (d) => { paintSee(d); return seeCal; };`)(
      (id) => els[id], (x) => String(x));
    return { chosen: see(d), hidden: els.seeWrap.hidden, options: els.seeSel.innerHTML };
  };
  const syd = { slug: 'syd', name: 'Sydaria' };
  const dina = { slug: 'dina', name: 'Dina' };
  assert.equal(run({ mine: ['syd'], calendars: [syd] }).hidden, true, 'a stylist: her own, nothing to choose');
  const all = run({ mine: ['dina'], calendars: [dina, syd] });
  assert.equal(all.hidden, false);
  assert.ok(all.options.includes('Mine') && all.options.includes('Sydaria'));
  // A login with no chair of its own opens on everyone's, not on an empty day.
  assert.equal(run({ mine: [], calendars: [dina, syd] }).chosen, 'all');
});

test("the page never asks for or draws another stylist's calendar for a stylist", () => {
  for (const gone of ['see=all', 'seeQs', 'busyOnly', 'busyChip', 'busyCard', 'data-other', 'cal-other', 'dg-other',
    'You can only book on your own calendar.']) {
    assert.ok(!html.includes(gone), `${gone} is gone`);
  }
  for (const load of ['loadDay', 'loadMonth', 'loadWeek']) {
    assert.ok(fnSrc(load).includes('seeFilter('), `${load} filters by the choice`);
  }
  // Mine by default, not remembered across a reload (RJ: "by default").
  assert.ok(html.includes("let seeCal = 'mine';"));
  assert.ok(html.includes("'Mine': "), 'its Spanish');
  assert.ok(html.includes("'Everyone’s': "));
});
