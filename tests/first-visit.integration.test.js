/**
 * New or returning (Sydaria's list, 2026-12-12, item 6): the ticket says
 * whether this is the client's first visit, by Home's own rule (visit.js
 * firstVisitSql): no earlier visit of theirs that was not cancelled, with
 * any stylist. Rolled back.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import pg from 'pg';
import { DateTime } from 'luxon';

import { createBooking } from '../api/_lib/booking.js';
import { ticketFor } from '../api/staff/_routes/appointment.js';
import { makeBookable } from './bookable.js';

const url = process.env.DATABASE_URL;
const skip = url ? false : 'DATABASE_URL is not set';
const isLocal = url?.includes('localhost') || url?.includes('127.0.0.1');

test('the first kept visit is a new client; later ones are returning; a cancelled one does not count', { skip }, async () => {
  const c = new pg.Client({ connectionString: url, ssl: isLocal ? false : { rejectUnauthorized: false } });
  await c.connect();
  try {
    await c.query('BEGIN');
    const { rows: [tenant] } = await c.query("SELECT id, slug, name, timezone FROM tenants WHERE slug = 'synergy'");
    await makeBookable(c, tenant.id, 'dina');
    const { rows: [ct] } = await c.query(
      "INSERT INTO contacts (tenant_id, name, phone) VALUES ($1, 'ZZ First Visit', '8135550131') RETURNING id", [tenant.id]);
    let day = DateTime.now().setZone(tenant.timezone).plus({ days: 14 }).startOf('day');
    while (day.weekday !== 2) day = day.plus({ days: 1 });
    const book = (hour, plus = 0) => createBooking(c, tenant, {
      serviceSlug: 'womens-cut', stylistSlug: 'dina', start: day.plus({ days: plus }).set({ hour }).toISO(),
      guestName: 'ZZ First Visit', guestPhone: '8135550131', contactId: ct.id, channel: 'staff', minLeadMin: 0,
    });
    const cancelled = await book(9);
    await c.query("UPDATE appointments SET status = 'cancelled' WHERE ref = $1", [cancelled.ref]);
    const first = await book(11);
    const second = await book(10, 7);

    assert.equal((await ticketFor(tenant, first.ref, c)).firstVisit, true, 'the cancelled one before it does not count');
    assert.equal((await ticketFor(tenant, second.ref, c)).firstVisit, false);

    // A visit with no client is neither.
    await c.query('UPDATE appointments SET contact_id = NULL WHERE ref = $1', [second.ref]);
    assert.equal((await ticketFor(tenant, second.ref, c)).firstVisit, null);
  } finally {
    await c.query('ROLLBACK').catch(() => {});
    await c.end();
  }
});
