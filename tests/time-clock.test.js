// The time clock's pure rules (RJ, 2026-12-11: "we need just to record"):
// the week shown, an entry's minutes, totals from closed entries only, the
// salon's local times turned into instants, and the CSV for payroll.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { DateTime } from 'luxon';

import {
  crossesDay, csvFor, entryMinutes, fmtMinutes, localToInstant, summarize, weekOf,
} from '../api/_lib/time-clock.js';
import { TIME_CLOCK_SCHEMA } from '../api/_lib/time-clock-schema.js';

const ET = 'America/New_York';

test('the week shown runs Monday to Monday on the salon clock', () => {
  const w = weekOf('2026-12-11', ET);
  assert.equal(w.key, '2026-12-07');
  assert.equal(w.from.toISO(), '2026-12-07T00:00:00.000-05:00');
  assert.equal(w.to.toISO(), '2026-12-14T00:00:00.000-05:00');
  const now = DateTime.fromISO('2026-12-13T23:30', { zone: ET });
  assert.equal(weekOf(null, ET, now).key, '2026-12-07');
  assert.equal(weekOf('nonsense', ET, now).key, '2026-12-07');
});

test('an entry is its whole minutes; an open one has none yet', () => {
  assert.equal(entryMinutes('2026-12-11T14:00:30Z', '2026-12-11T22:15:10Z'), 494);
  assert.equal(entryMinutes('2026-12-11T14:00:00Z', null), null);
});

test('a shift across the spring clock change counts real minutes, on the day it started', () => {
  const start = DateTime.fromISO('2026-03-07T22:00', { zone: ET }).toJSDate();
  const end = DateTime.fromISO('2026-03-08T06:00', { zone: ET }).toJSDate();
  assert.equal(entryMinutes(start, end), 420);
  const s = summarize([{ startedAt: start, endedAt: end }], ET);
  assert.deepEqual(s.days, { '2026-03-07': 420 });
  assert.equal(s.totalMin, 420);
});

test('totals count closed entries only', () => {
  const s = summarize([
    { startedAt: '2026-12-08T14:00:00Z', endedAt: '2026-12-08T18:00:00Z' },
    { startedAt: '2026-12-09T14:00:00Z', endedAt: null },
  ], ET);
  assert.equal(s.totalMin, 240);
  assert.equal(s.openCount, 1);
  assert.deepEqual(s.days, { '2026-12-08': 240 });
});

test('a local date and time becomes an instant on the salon clock', () => {
  assert.equal(localToInstant('2026-12-11', '09:05', ET).toISOString(), '2026-12-11T14:05:00.000Z');
  assert.throws(() => localToInstant('2026-12-11', '25:00', ET), (e) => e.status === 400);
  assert.throws(() => localToInstant('2026-13-40', '09:00', ET), (e) => e.status === 400);
});

test('the CSV lists every entry, open ones as OPEN, a total per person, and defuses formulas', () => {
  const csv = csvFor([
    { name: 'ZZ Front Desk', entries: [
      { startedAt: '2026-12-08T14:00:00Z', endedAt: '2026-12-08T22:30:00Z', lastReason: 'Forgot to clock out' },
      { startedAt: '2026-12-09T14:00:00Z', endedAt: null },
    ] },
    { name: '=cmd', entries: [{ startedAt: '2026-12-10T14:00:00Z', endedAt: '2026-12-10T15:00:00Z' }] },
  ], ET);
  const lines = csv.trim().split('\n');
  assert.equal(lines[0], 'Person,Date,In,Out,Minutes,Hours,Fixed,Check');
  assert.equal(lines[1], 'ZZ Front Desk,2026-12-08,9:00 AM,5:30 PM,510,8.50,Forgot to clock out,');
  assert.equal(lines[2], 'ZZ Front Desk,2026-12-09,9:00 AM,OPEN,,,,');
  assert.equal(lines[3], 'ZZ Front Desk,Total,,,510,8.50,,');
  assert.ok(csv.includes("'=cmd"));
});

test('minutes read as hours and minutes', () => {
  assert.equal(fmtMinutes(1935), '32h 15m');
  assert.equal(fmtMinutes(45), '0h 45m');
  assert.equal(fmtMinutes(0), '0h 00m');
});

test('075 runs with ensure-schema, and the open-entry rule is the database\'s', () => {
  const src = readFileSync(new URL('../api/_lib/ensure-schema.js', import.meta.url), 'utf8');
  assert.match(src, /\.\.\.TIME_CLOCK_SCHEMA/);
  const all = TIME_CLOCK_SCHEMA.join('\n');
  assert.match(all, /time_clock boolean NOT NULL DEFAULT false/);
  assert.match(all, /UNIQUE INDEX IF NOT EXISTS time_entries_one_open ON time_entries \(staff_user_id\) WHERE ended_at IS NULL/);
  assert.match(all, /ended_at IS NULL OR ended_at > started_at/);
  assert.doesNotMatch(all, /REFERENCES staff_users/);
  // 075, and 076 for how an entry ended (Pause and Stop).
  const mig = ['075-time-clock.sql', '076-time-clock-pause.sql']
    .map((f) => readFileSync(new URL(`../db/migrations/${f}`, import.meta.url), 'utf8')).join('\n');
  for (const sql of TIME_CLOCK_SCHEMA) assert.ok(mig.replace(/\r\n/g, '\n').includes(sql), sql.split('\n')[0]);
});

test('a shift that ends on a later day than it started is marked for a check, until it is fixed', () => {
  // A forgotten clock-out closed the next morning: recorded as it is, but marked.
  assert.equal(crossesDay('2026-12-08T14:00:00Z', '2026-12-09T14:05:00Z', ET), true);
  assert.equal(crossesDay('2026-12-08T14:00:00Z', '2026-12-08T22:00:00Z', ET), false);
  // Still open from an earlier day (now is the next day).
  const now = DateTime.fromISO('2026-12-09T09:00', { zone: ET });
  assert.equal(crossesDay('2026-12-08T14:00:00Z', null, ET, now), true);
  assert.equal(crossesDay('2026-12-09T13:00:00Z', null, ET, now), false);
  const csv = csvFor([{ name: 'ZZ Desk', entries: [
    { startedAt: '2026-12-08T14:00:00Z', endedAt: '2026-12-09T14:05:00Z' },
    { startedAt: '2026-12-10T14:00:00Z', endedAt: '2026-12-11T06:00:00Z', lastReason: 'Late event' },
  ] }], ET);
  const lines = csv.trim().split('\n');
  assert.ok(lines[1].endsWith(',Ran past midnight'), lines[1]);
  assert.ok(lines[2].endsWith(',Late event,'), lines[2]);
});
