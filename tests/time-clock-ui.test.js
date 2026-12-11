// The time clock in the console (RJ, 2026-12-11): a Clock in button in the
// top bar for people marked "Uses the time clock", a confirm before clocking
// out, My hours on the Team tab, the owner's Time clock card with Fix, Add
// missed entry and the CSV, and the switch in the person's window. The
// browser never sends a time for its own clock in or out.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../staff/index.html', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const between = (a, b) => {
  const i = html.indexOf(a);
  assert.ok(i >= 0, `missing ${a}`);
  const j = html.indexOf(b, i);
  assert.ok(j > i, `missing ${b} after ${a}`);
  return html.slice(i, j);
};

test('the pieces are on the page', () => {
  for (const id of ['clockBtn', 'clockGo', 'clockPause', 'clockStop', 'clockDlg', 'myHoursCard', 'tcCard', 'tcFixDlg', 'memberClockWrap', 'memberClock']) {
    assert.match(html, new RegExp(`id="${id}"`), id);
  }
});

test('Start, Pause and Stop send no time of their own, and Stop is confirmed first', () => {
  // RJ, 2026-12-11: "play pause stop like ClickUp".
  const js = between('/* time clock: start */', '/* time clock: end */');
  // Start and Pause go through clockAct, which sends the action alone.
  assert.match(between('async function clockAct(action, said)', '\n}\n'), /JSON\.stringify\(\{ action \}\)/);
  assert.match(js, /clockAct\('in'/);
  assert.match(js, /clockAct\('pause'/);
  assert.match(js, /JSON\.stringify\(\{ action: 'stop' \}\)/);
  assert.doesNotMatch(js, /action: '(in|out|pause|stop)', /);
  const stop = between("$('clockStop').addEventListener('click'", '});\n');
  assert.match(stop, /clockDlg/);
  assert.doesNotMatch(stop, /action: 'stop'/);
  // The timer keeps the day's total across a pause.
  assert.match(between('function paintClock()', '\n}\n'), /today\?\.workedMin/);
  // A clock-in left from an earlier day can only be stopped, never paused.
  assert.match(between('function paintClock()', '\n}\n'), /clockPause'\)\.hidden = [^;]*stale/);
});

test('the Time clock card is the owner\'s and admins\'; the switch is never the agency\'s', () => {
  const js = between('/* time clock: start */', '/* time clock: end */');
  assert.match(js, /\$\('tcCard'\)\.hidden = !me\?\.user\?\.canManageTeam/);
  const sw = between('function paintMemberClock(m, self)', '\n}\n');
  assert.match(sw, /canManageTeam/);
  assert.match(sw, /agency/);
  assert.match(js, /timeClock: want/);
  assert.match(js, /'\/api\/staff\/team'/);
});

test('the CSV is a link to the server\'s own download', () => {
  const js = between('/* time clock: start */', '/* time clock: end */');
  assert.match(js, /\/api\/staff\/clock\?team=1&week=\$\{[^}]+\}&csv=1/);
});

test('every new phrase has its Spanish', () => {
  const es = between('const I18N_ES = {', '\n};');
  for (const p of ['Start', 'Pause', 'Stop', 'Paused', 'Stop for the day', 'Clock in', 'Time clock', 'My hours', 'Uses the time clock',
    'Add missed entry', 'Download week (CSV)', 'Still clocked in', 'Fix', 'Reason']) {
    assert.ok(es.includes(`'${p}':`), p);
  }
});

test('only a forgotten clock-out is amber; clocking it out says how long it records', () => {
  const row = between('function tcEntryRow(e', '\n}\n');
  assert.match(row, /e\.stale/);
  assert.match(row, /e\.overnight/);
  const stop = between("$('clockStop').addEventListener('click'", '});\n');
  assert.match(stop, /stale/);
  assert.match(stop, /tell the owner/);
});
