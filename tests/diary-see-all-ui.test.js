/**
 * Appt. Book's "whose calendar" dropdown (RJ, 2026-12-15, placed right after
 * the calendar button): My calendar by default, each stylist, All stylists.
 * The owner filters what she already sees; a stylist asks for see=all and
 * gets the other chairs as busy times only, which nothing on the grid can
 * open, drag or book into. Read from the console's source, and the pure
 * filter run on sample data.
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
      { stylistSlug: 'syd', status: 'busy', busyOnly: true },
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
  assert.equal(one.booked, 1, 'a busy time is not one of hers to count');
  const all = seeFilter(d, 'all');
  assert.deepEqual(all.team.map((t) => t.stylistSlug), ['dina', 'syd'], 'her own column first');
  assert.equal(all.appointments.length, 4);
});

test('another chair is busy times only on the grid, and cannot be booked into', () => {
  const render = fnSrc('renderDiary');
  assert.ok(render.includes('if (a.busyOnly) return busyCard(a)'), 'a busy time is drawn as one');
  assert.ok(render.includes('data-other'), 'their column is marked');
  assert.ok(/b\.busyOnly\s*\?/.test(render), 'their block is not a button');
  assert.ok(html.includes("if (col.dataset.other) { toast('You can only book on your own calendar.'); return; }"));
  // Asked of the server only when another calendar is chosen.
  assert.ok(fnSrc('seeQs').includes("'&see=all'"));
  for (const load of ['loadDay', 'loadMonth', 'loadWeek']) {
    assert.ok(fnSrc(load).includes('seeQs()'), `${load} asks with the choice`);
    assert.ok(fnSrc(load).includes('seeFilter('), `${load} filters by it`);
  }
  // My calendar by default, not remembered across a reload (RJ: "by default").
  assert.ok(html.includes("let seeCal = 'mine';"));
  assert.ok(html.includes("'My calendar': "), 'its Spanish');
  assert.ok(html.includes("'All stylists': "));
});
