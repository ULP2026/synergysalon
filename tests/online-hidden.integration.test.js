/**
 * A stylist kept on the team but off online booking (asked for 2026-12-10:
 * Sydaria tests the app's booking and was being booked by real guests from
 * the website; she was put back online on 2026-12-11, asked for by RJ, and
 * hidden again later that day, also asked for by RJ; the rule is tested with a
 * ZZ slug of its own, so it holds whoever is on the list). ONLINE_HIDDEN_STYLISTS in config.js: the website survey does
 * not list her, guests get no times with her and cannot book her, "first
 * available" never lands on her, and the starting prices leave her out. The
 * desk and the team still book her as before.
 *
 * Writes a ZZ stylist under the hidden slug and removes it after.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { DateTime } from 'luxon';

import { availableSlots } from '../api/_lib/availability.js';
import { createBooking } from '../api/_lib/booking.js';
import { ONLINE_HIDDEN_STYLISTS } from '../api/_lib/config.js';
import { pool } from '../api/_lib/db.js';
import { setGoogleReaderForTests } from '../api/_lib/google-busy.js';
import services from '../api/services.js';

const skip = process.env.DATABASE_URL ? false : 'DATABASE_URL is not set';
const SLUG = 'zz-online-hidden';

function call(route, url) {
  return new Promise((resolve) => {
    const res = {
      statusCode: 200, headers: {},
      status(c) { this.statusCode = c; return this; },
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; return this; },
      end(text) { resolve({ status: this.statusCode, body: text ? JSON.parse(text) : null }); },
    };
    route({ method: 'GET', url, headers: { host: 'localhost' } }, res);
  });
}

test('Sydaria is kept off online booking again (RJ, 2026-12-11, later the same day)', () => {
  assert.deepEqual(ONLINE_HIDDEN_STYLISTS.synergy, ['sydaria-davila']);
});

test('a stylist hidden from online booking: no times, no booking, not listed; the desk still books', { skip }, async () => {
  const db = pool();
  const { rows: [tenant] } = await db.query("SELECT id, slug, name, timezone FROM tenants WHERE slug = 'synergy'");
  const clean = async () => {
    await db.query(`DELETE FROM appointments WHERE stylist_id IN (SELECT id FROM stylists WHERE tenant_id = $1 AND slug = $2)`, [tenant.id, SLUG]);
    await db.query(`DELETE FROM contacts WHERE tenant_id = $1 AND email = 'zz-hidden@example.com'`, [tenant.id]);
    await db.query(`DELETE FROM stylists WHERE tenant_id = $1 AND slug = $2`, [tenant.id, SLUG]);
    await db.query(`DELETE FROM staff_users WHERE email = 'zz-hidden-stylist@example.com'`);
  };
  await clean();
  const list = (ONLINE_HIDDEN_STYLISTS.synergy ??= []);
  list.push(SLUG);
  const c = await db.connect();
  try {
    // Google connected (a pasted address) with nothing in it, Tami's services
    // and hours: everything that makes a stylist bookable online.
    const { rows: [u] } = await c.query(
      `INSERT INTO staff_users (tenant_id, email, password_hash, name, role, onboarded_at, google_ics)
       VALUES ($1, 'zz-hidden-stylist@example.com', 'x', 'ZZ Hidden', 'stylist', now(),
               'https://calendar.google.com/calendar/ical/zz/private-x/basic.ics') RETURNING id`, [tenant.id]);
    const { rows: [s] } = await c.query(
      `INSERT INTO stylists (tenant_id, slug, name, staff_user_id) VALUES ($1, $2, 'ZZ Hidden', $3) RETURNING id`,
      [tenant.id, SLUG, u.id]);
    await c.query(
      `INSERT INTO stylist_services (stylist_id, service_id)
       SELECT $1, v.id FROM services v WHERE v.tenant_id = $2 AND v.slug = 'womens-cut'`, [s.id, tenant.id]);
    for (let wd = 0; wd < 7; wd++) {
      await c.query(`INSERT INTO stylist_hours (stylist_id, weekday, starts_at, ends_at) VALUES ($1, $2, '09:00', '17:00')`, [s.id, wd]);
    }
    setGoogleReaderForTests(async () => []);

    let day = DateTime.now().setZone(tenant.timezone).plus({ days: 21 }).startOf('day');
    while (day.weekday !== 2) day = day.plus({ days: 1 });
    const ten = day.set({ hour: 10 });
    const range = { serviceSlug: 'womens-cut', fromDate: day.toISODate(), toDate: day.toISODate() };

    // Guests: no times with her, no booking with her, not "first available".
    await assert.rejects(availableSlots(c, tenant, { ...range, stylistSlug: SLUG, google: true }),
      (err) => err.status === 404);
    await assert.rejects(createBooking(c, tenant, {
      serviceSlug: 'womens-cut', stylistSlug: SLUG, start: ten.toISO(),
      guestName: 'ZZ Hidden Guest', guestEmail: 'zz-hidden@example.com', channel: 'online',
    }), (err) => err.status === 404);
    const anyone = await availableSlots(c, tenant, { ...range, google: true }).catch(() => ({ stylists: [] }));
    assert.ok(!anyone.stylists.some((x) => x.slug === SLUG), 'not among "first available"');

    // The desk still sees her hours.
    const desk = await availableSlots(c, tenant, { ...range, stylistSlug: SLUG });
    assert.ok(desk.days.flatMap((d) => d.slots).some((x) => DateTime.fromISO(x.start).toMillis() === ten.toMillis()),
      'the desk is offered 10:00 with her');

    // The website survey's list leaves her out altogether.
    const r = await call(services, '/api/services?salon=synergy');
    assert.equal(r.status, 200);
    assert.ok(!r.body.stylists.some((x) => x.slug === SLUG), 'not in the survey\'s stylists');
    assert.ok(!r.body.services.some((v) => v.stylists.includes(SLUG)), 'not under any service');
  } finally {
    list.splice(list.indexOf(SLUG), 1);
    setGoogleReaderForTests(async () => []);
    c.release();
    await clean();
  }
});
