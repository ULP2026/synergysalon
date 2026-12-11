/**
 * The time clock's rules, kept apart from the route so they can be tested
 * without a database (RJ, 2026-12-11: "we need just to record").
 *
 * Nothing here decides pay. The week is Monday to Monday on the salon's
 * clock, only so the owner has something to read a page at a time; the CSV
 * gives every entry with its date, so payroll can cut it any way it likes.
 * An entry belongs to the day it started on, even across midnight, and is
 * counted in whole minutes of real elapsed time (a shift across a clock
 * change is as long as it really was). Totals count closed entries only.
 */
import { DateTime } from 'luxon';

import { HttpError } from './http.js';

const asDate = (v) => (v instanceof Date ? v : new Date(v));

/** The week holding `dateIso` (or now), Monday 00:00 to the next Monday. */
export function weekOf(dateIso, zone, now = DateTime.now()) {
  let day = typeof dateIso === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateIso)
    ? DateTime.fromISO(dateIso, { zone }) : null;
  if (!day || !day.isValid) day = now.setZone(zone);
  const from = day.startOf('day').minus({ days: day.weekday - 1 });
  return { from, to: from.plus({ weeks: 1 }), key: from.toISODate() };
}

/** Whole minutes of an entry; null while it is open. */
export function entryMinutes(startedAt, endedAt) {
  if (!endedAt) return null;
  return Math.floor((asDate(endedAt).getTime() - asDate(startedAt).getTime()) / 60_000);
}

/** The salon-clock date an entry started on. */
export function dayOf(startedAt, zone) {
  return DateTime.fromJSDate(asDate(startedAt), { zone }).toISODate();
}

/**
 * Whether an entry ends on a later salon day than it started, or, still
 * open, started before today. Nobody's shift here runs past midnight, so
 * this is how a forgotten clock-out shows: it is recorded exactly as it
 * is (RJ: "just record"), and marked for the owner to look at.
 */
export function crossesDay(startedAt, endedAt, zone, now = DateTime.now()) {
  const end = endedAt ? dayOf(endedAt, zone) : now.setZone(zone).toISODate();
  return dayOf(startedAt, zone) !== end;
}

/** Totals per day and for the whole list, from closed entries only. */
export function summarize(entries, zone) {
  const days = {};
  let totalMin = 0;
  let openCount = 0;
  for (const e of entries) {
    const min = entryMinutes(e.startedAt, e.endedAt);
    if (min === null) { openCount += 1; continue; }
    const d = dayOf(e.startedAt, zone);
    days[d] = (days[d] || 0) + min;
    totalMin += min;
  }
  return { totalMin, days, openCount };
}

/** A date and an HH:MM on the salon's clock, as an instant. */
export function localToInstant(date, time, zone) {
  const okDate = typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date);
  const okTime = typeof time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(time);
  const dt = okDate && okTime ? DateTime.fromISO(`${date}T${time}`, { zone }) : null;
  if (!dt || !dt.isValid) throw new HttpError(400, 'Please give a real date and time.');
  return dt.toJSDate();
}

/** 1935 → "32h 15m". */
export function fmtMinutes(min) {
  const m = Math.max(0, Math.floor(min || 0));
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

const hours = (min) => (min / 60).toFixed(2);
const clock = (v, zone) => DateTime.fromJSDate(asDate(v), { zone }).toFormat('h:mm a');

/**
 * One cell. A cell that starts like a formula is prefixed with a quote, so
 * a name or reason typed as "=..." is read as text in Excel, never run.
 */
function cell(v) {
  let s = v === null || v === undefined ? '' : String(v);
  if (/^[=+\-@]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * The CSV for payroll: every entry, then a total per person. Check says
 * "Ran past midnight" for a closed entry nobody has fixed that ends on a
 * later day than it started (a likely forgotten clock-out).
 */
export function csvFor(people, zone) {
  const rows = [['Person', 'Date', 'In', 'Out', 'Minutes', 'Hours', 'Fixed', 'Check']];
  for (const p of people) {
    const sorted = [...(p.entries || [])].sort((a, b) => asDate(a.startedAt) - asDate(b.startedAt));
    for (const e of sorted) {
      const min = entryMinutes(e.startedAt, e.endedAt);
      rows.push([p.name, dayOf(e.startedAt, zone), clock(e.startedAt, zone),
        e.endedAt ? clock(e.endedAt, zone) : 'OPEN',
        min === null ? '' : min, min === null ? '' : hours(min), e.lastReason || '',
        e.endedAt && !e.lastReason && crossesDay(e.startedAt, e.endedAt, zone) ? 'Ran past midnight' : '']);
    }
    if (sorted.length) {
      const { totalMin } = summarize(sorted, zone);
      rows.push([p.name, 'Total', '', '', totalMin, hours(totalMin), '', '']);
    }
  }
  return `${rows.map((r) => r.map(cell).join(',')).join('\n')}\n`;
}
