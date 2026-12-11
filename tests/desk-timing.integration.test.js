/**
 * Initial, Process and Complete typed at the desk (RJ, 2026-12-11, from
 * Envision's Book Appointment): the booking is that long, with that
 * processing break, instead of the stylist's own figures; the times offered
 * are worked out for it; the price stays the stylist's. Rolled back.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import pg from 'pg';
import { DateTime } from 'luxon';

import { availableSlots } from '../api/_lib/availability.js';
import { createBooking } from '../api/_lib/booking.js';
import { deskTiming } from '../api/_lib/timing.js';
import { makeBookable } from './bookable.js';

const url = process.env.DATABASE_URL;
const skip = url ? false : 'DATABASE_URL is not set';
const isLocal = url?.includes('localhost') || url?.includes('127.0.0.1');

test('deskTiming reads the three boxes, or nothing when none is typed', () => {
  assert.equal(deskTiming({}), null);
  assert.equal(deskTiming({ initial: '', process: '', complete: '' }), null);
  assert.deepEqual(deskTiming({ initial: 45, process: 0, complete: 0 }), { durationMin: 45, breaks: [] });
  assert.deepEqual(deskTiming({ initial: '30', process: '40', complete: '25' }), { durationMin: 95, breaks: [[30, 40]] });
  assert.throws(() => deskTiming({ initial: 0, process: 0, complete: 0 }), /Initial/);
  assert.throws(() => deskTiming({ initial: 30, process: 45, complete: 0 }), /Complete/);
  assert.throws(() => deskTiming({ initial: 30, process: -5, complete: 10 }), /Process/);
  assert.throws(() => deskTiming({ initial: 600, process: 100, complete: 100 }), /12 hours/);
});

test('a desk booking takes the typed minutes and break, priced as the stylist prices it', { skip }, async () => {
  const c = new pg.Client({ connectionString: url, ssl: isLocal ? false : { rejectUnauthorized: false } });
  await c.connect();
  try {
    await c.query('BEGIN');
    const { rows: [tenant] } = await c.query("SELECT id, slug, name, timezone FROM tenants WHERE slug = 'synergy'");
    await makeBookable(c, tenant.id, 'dina');
    await c.query(
      "UPDATE stylists SET service_details = $2::jsonb WHERE tenant_id = $1 AND slug = 'dina'",
      [tenant.id, JSON.stringify({ lunch: false, color: { on: true, start: 30, break: 30, finish: 30 }, items: { 'single-process-color': { on: true, price: 69 } } })],
    );
    // A menu price, so the comparison below means something (rolled back).
    await c.query("UPDATE services SET price_cents = 6900 WHERE tenant_id = $1 AND slug = 'single-process-color'", [tenant.id]);
    let day = DateTime.now().setZone(tenant.timezone).plus({ days: 21 }).startOf('day');
    while (day.weekday !== 2) day = day.plus({ days: 1 });   // Tuesday, 9 to 3
    const timing = deskTiming({ initial: 45, process: 60, complete: 15 });

    // The day ends at 3:00. At 1:15 Dina's own 30 + 45 + 30 (Single Process
    // breaks for 45 at least) ends at 3:00 and fits; the typed 45 + 60 + 15
    // would end at 3:15, so it is not offered.
    const offered = async (t) => new Set((await availableSlots(c, tenant, {
      serviceSlug: 'single-process-color', stylistSlug: 'dina', fromDate: day.toISODate(), toDate: day.toISODate(),
      minLeadMin: 0, timing: t,
    })).days.flatMap((d) => d.slots).map((s) => DateTime.fromISO(s.start).setZone(tenant.timezone).toFormat('HH:mm')));
    const own = await offered(null);
    const typed = await offered(timing);
    assert.ok(own.has('13:15'), 'their own 105 minutes fits at 1:15');
    assert.ok(!typed.has('13:15'), 'the typed 120 minutes does not');
    assert.ok(typed.has('13:00'));

    const a = await createBooking(c, tenant, {
      serviceSlug: 'single-process-color', stylistSlug: 'dina', start: day.set({ hour: 11 }).toISO(),
      guestName: 'ZZ Desk Timing', guestPhone: '8135550109', channel: 'staff', minLeadMin: 0, timing,
    });
    assert.equal(a.duration_min, 120);
    assert.deepEqual(a.breaks, [[45, 60]]);
    // Priced exactly as the same service booked without typed minutes.
    const plain = await createBooking(c, tenant, {
      serviceSlug: 'single-process-color', stylistSlug: 'dina', start: day.set({ hour: 9 }).toISO(),
      guestName: 'ZZ Desk Timing Plain', guestPhone: '8135550111', channel: 'staff', minLeadMin: 0,
    });
    assert.equal(plain.duration_min, 105);
    assert.equal(a.price_cents, plain.price_cents);
    assert.equal(a.price_cents, 6900);

    // The break is free time: another visit fits inside it.
    const cut = await createBooking(c, tenant, {
      serviceSlug: 'womens-cut', stylistSlug: 'dina', start: day.set({ hour: 11, minute: 45 }).toISO(),
      guestName: 'ZZ Desk Timing Cut', guestPhone: '8135550110', channel: 'staff', minLeadMin: 0,
      timing: deskTiming({ initial: 45 }),
    });
    assert.equal(cut.duration_min, 45);
  } finally {
    await c.query('ROLLBACK').catch(() => {});
    await c.end();
  }
});
