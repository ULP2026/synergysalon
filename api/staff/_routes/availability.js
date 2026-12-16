/**
 * GET /api/staff/availability?service=&stylist=&date=YYYY-MM-DD[&to=YYYY-MM-DD][&with=a,b]
 *
 * &with lists the visit's other services, as on the public page: the times
 * then fit all of them with one stylist who does every one (Karen's "anything
 * else in the same visit?").
 *
 * With &to, every day from date to to (six weeks at most, what a month view
 * shows), so New appointment's calendar can grey out the days with nothing
 * free. Without it, the one day, as before.
 *
 * &fits=a,b asks which of those services could still join the visit that day,
 * and with &at=675 (minutes into the day) at that very time: the answer's
 * `fits`, so Karen offers no add-on there is no time for (2026-12-15). One
 * day only.
 *
 * The same engine the public page uses, with one difference: no minimum lead
 * time. A guest should not book online for ten minutes' time, but a member of
 * staff looking at the person in front of them should be able to.
 */
import { requireStaff } from '../../_lib/auth.js';
import { bookableSlug } from '../../_lib/scope.js';
import { availableSlots } from '../../_lib/availability.js';
import { pool } from '../../_lib/db.js';
import { HttpError, handler, json, requireDate, requireId } from '../../_lib/http.js';
import { tenantForUser } from '../../_lib/tenant.js';
import { deskTiming } from '../../_lib/timing.js';

/** The desk's Initial, Process and Complete (2026-12-11), or null; a slip is a 400. */
export function typedTiming(src) {
  try {
    return deskTiming(src);
  } catch (err) {
    throw new HttpError(400, err.message, 'BAD_TIMING');
  }
}

export default handler({
  async GET(req, res) {
    const user = await requireStaff(req);
    const tenant = await tenantForUser(user);
    const url = new URL(req.url, 'http://localhost');

    const serviceSlug = requireId(url.searchParams.get('service'), 'Service');
    const stylistParam = url.searchParams.get('stylist');
    // Their own chair only, for anyone but the owner (scope.js).
    const stylistSlug = await bookableSlug(user, stylistParam && stylistParam !== 'any'
      ? requireId(stylistParam, 'Stylist')
      : null);
    const date = requireDate(url.searchParams.get('date'), 'Date');
    const to = url.searchParams.get('to') ? requireDate(url.searchParams.get('to'), 'End date') : date;
    const span = (Date.parse(to) - Date.parse(date)) / 86_400_000;
    if (!(span >= 0 && span <= 42)) throw new HttpError(400, 'Ask for six weeks at most, ending after it starts.');
    const extraServiceSlugs = String(url.searchParams.get('with') || '')
      .split(',').map((x) => x.trim()).filter(Boolean).slice(0, 5)
      .map((x) => requireId(x, 'Service'));

    const tryExtras = String(url.searchParams.get('fits') || '')
      .split(',').map((x) => x.trim()).filter(Boolean).slice(0, 60)
      .map((x) => requireId(x, 'Service'));
    const atText = url.searchParams.get('at');
    const tryAt = atText == null || atText === '' ? null : Number(atText);
    if (tryExtras.length && to !== date) throw new HttpError(400, 'Ask what fits one day at a time.');
    if (tryAt != null && !(Number.isInteger(tryAt) && tryAt >= 0 && tryAt < 1440)) throw new HttpError(400, 'That time is not valid.');

    // Typed minutes (Book Appointment's Initial, Process, Complete).
    const timing = typedTiming({
      initial: url.searchParams.get('initial'), process: url.searchParams.get('process'), complete: url.searchParams.get('complete'),
    });

    const client = await pool().connect();
    try {
      const { service, visit, stylists, days, open, fits } = await availableSlots(client, tenant, {
        serviceSlug, stylistSlug, fromDate: date, toDate: to, minLeadMin: 0, extraServiceSlugs, timing, tryExtras, tryAt,
      });
      return json(res, 200, {
        timezone: tenant.timezone,
        // The visit as the stylist would do it (timing.js), not the table's estimate.
        service: { slug: service.slug, name: service.name, durationMin: visit.durationMin },
        // Its processing breaks too, so Book Appointment can fill in Initial,
        // Process and Complete as that stylist would do it.
        breaks: visit.breaks || [],
        stylists: stylists.map(({ slug, name }) => ({ slug, name })),
        // Each date's working day in minutes, [start, finish]: the time list
        // shows every time in it, the ones not free greyed out.
        open,
        ...(fits ? { fits } : {}),
        days: days.map((d) => ({
          date: d.date,
          slots: d.slots.map(({ start, stylists: who }) => ({ start, stylists: who })),
        })),
      });
    } finally {
      client.release();
    }
  },
});
