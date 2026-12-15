/**
 * GET /api/staff/diary?date=YYYY-MM-DD: one day's book, by stylist.
 * GET /api/staff/diary?month=YYYY-MM   : the same rows for a whole month.
 * POST   /api/staff/diary                : put a LUNCH or BLOCK on a stylist.
 * DELETE /api/staff/diary                : take one off again.
 *
 * Lunch and blocks are rows in time_off, the table availability already
 * subtracts, so a block on the day view is the same thing that stops the
 * time being sold. A separate "display only" block would be a picture of a
 * break that the booking form ignores.
 *
 * One query serves both because the month view is the day view zoomed out:
 * the same appointments, grouped by date. A second endpoint would be a second
 * place for the two to disagree about what "cancelled" looks like.
 *
 * The day also carries a column per team member who has connected Google
 * Calendar: their busy times that day, read live from Google (google.js says
 * why only the times). Live rather than synced, because a copy would be
 * wrong the moment they moved something in Google, and a day is one request.
 *
 * Scoped to the signed-in user's salon, never to a tenant named in the query
 * string. Cancelled appointments are included but marked, because the front
 * desk needs to see that the 2pm was cancelled rather than wonder where it
 * went.
 */
import { waitUntil } from '@vercel/functions';
import { DateTime } from 'luxon';

import { assertSameOrigin, canManageTeam, notAgencySql, requireStaff } from '../../_lib/auth.js';
import { releaseExpiredHolds } from '../../_lib/card-hold.js';
import { query } from '../../_lib/db.js';
import {
  busyBetween, calendarProblem, dropBlock, googleConfigured, pushBlock,
} from '../../_lib/google.js';
import { icsBusyBetween, openLink } from '../../_lib/google-ics.js';
import {
  HttpError, handler, json, readJson, requireDate, requireString,
} from '../../_lib/http.js';
import { chairLoginJoin, chairLoginSql, GOOGLE_CONNECTED_SQL } from '../../_lib/google-busy.js';
import { noShowAfterMin } from '../../_lib/noshow-policy.js';
import { salonWeek } from '../../_lib/salon-hours.js';
import { chairIds, chairOf } from '../../_lib/scope.js';
import { tenantForUser } from '../../_lib/tenant.js';
import {
  LUNCH, cleanBreaks, cleanDown, flexLunchOn, lunchGap, workSpans,
} from '../../_lib/timing.js';
import { firstVisitSql, visitNameSql } from '../../_lib/visit.js';

/**
 * Put a lunch or a block on a stylist: the Block time window on Appt. Book
 * and Karen (karen-actions.js, once the person confirms) both come here.
 *
 * Three ways to say when (2026-11-14, after Dina asked Karen to "block off
 * my book on November 26th, 27th and 28th" and found no way to do it in the
 * app either):
 *   { date, allDay: true }: the stylist's whole working day, from their
 *     earliest start to their latest finish that weekday. A day they do not
 *     work is refused: nothing there is bookable to block.
 *   { date, from, to }: "HH:MM" to "HH:MM" on that day.
 *   { start, minutes }: as the day grid always sent.
 * Anyone but the owner blocks only their own chair (scope.js). `dry` checks
 * it and says when it would be, saving nothing (Karen's proposal).
 */
export async function addBlock(tenant, user, body, db = null, { dry = false } = {}) {
  const q = db ? db.query.bind(db) : query;
  const zone = tenant.timezone;
  const kind = body.kind === 'lunch' ? 'lunch' : 'block';
  const slug = requireString(body.stylist, 'Stylist', { max: 60 });
  const chair = await chairOf(user, db);
  if (chair && !chair.slugs.includes(slug)) throw new HttpError(403, 'You can only block your own time.');
  const { rows: [st] } = await q(
    'SELECT id, name FROM stylists WHERE tenant_id = $1::uuid AND slug = $2::text',
    [tenant.id, slug],
  );
  if (!st) throw new HttpError(404, 'No such stylist.');

  let start;
  let minutes;
  const hhmm = /^([01]?\d|2[0-3]):([0-5]\d)$/;
  const atTime = (day, t, what) => {
    const m = String(t || '').trim().match(hhmm);
    if (!m) throw new HttpError(400, `${what} must be a time like 09:30.`);
    return day.set({ hour: Number(m[1]), minute: Number(m[2]), second: 0, millisecond: 0 });
  };
  if (body.date) {
    const day = DateTime.fromISO(requireDate(body.date, 'Date'), { zone });
    if (!day.isValid) throw new HttpError(400, 'That date is not valid.');
    if (body.allDay) {
      const { rows: [h] } = await q(
        `SELECT to_char(min(starts_at), 'HH24:MI') AS a, to_char(max(ends_at), 'HH24:MI') AS b
           FROM stylist_hours WHERE stylist_id = $1::uuid AND weekday = $2::int`,
        [st.id, day.weekday % 7],
      );
      if (!h?.a) {
        throw new HttpError(409, `${st.name} doesn't work on ${day.toFormat('cccc')}s, so nothing on ${day.toFormat('LLL d')} can be booked anyway.`);
      }
      start = atTime(day, h.a, 'Start');
      minutes = Math.round(atTime(day, h.b, 'End').diff(start, 'minutes').minutes);
    } else {
      start = atTime(day, body.from, 'From');
      minutes = Math.round(atTime(day, body.to, 'To').diff(start, 'minutes').minutes);
      if (minutes <= 0) throw new HttpError(400, 'A block has to end after it starts.');
    }
  } else {
    start = DateTime.fromISO(requireString(body.start, 'Start', { max: 40 }), { zone });
    if (!start.isValid) throw new HttpError(400, 'Start must be a date and time.');
    minutes = Math.round(Number(body.minutes));
  }
  if (!Number.isFinite(minutes) || minutes < 15 || minutes > 16 * 60) {
    throw new HttpError(400, 'A block is between 15 minutes and 16 hours.');
  }
  const reason = kind === 'lunch'
    ? 'Lunch'
    : (String(body.reason || '').trim().slice(0, 120) || 'Blocked');
  if (dry) {
    return { id: null, kind, stylist: st.name, stylistId: st.id, reason, startsAt: start.toISO(), endsAt: start.plus({ minutes }).toISO(), minutes };
  }

  const { rows } = await q(
    `INSERT INTO time_off (tenant_id, stylist_id, during, reason)
     VALUES ($1::uuid, $2::uuid,
             tstzrange($3::timestamptz, $3::timestamptz + make_interval(mins => $4::int), '[)'), $5::text)
     RETURNING id`,
    [tenant.id, st.id, start.toISO(), minutes, reason],
  );
  const id = rows[0].id;
  const endsAt = start.plus({ minutes });
  // A copy in the stylist's Google Calendar when they signed in with
  // Google, so their phone shows the time as taken too. The block is
  // saved either way: Google being slow or refusing never undoes it, and
  // the answer does not wait for Google (waitUntil finishes the copy).
  if (googleConfigured()) waitUntil((async () => {
    const { rows: who } = await query(
      `SELECT u.id FROM stylists s ${chairLoginJoin('s', 'u')}
        WHERE s.tenant_id = $1::uuid AND s.slug = $2::text
          AND (to_jsonb(u) ->> 'google_refresh_token') IS NOT NULL`,
      [tenant.id, slug],
    ).catch(() => ({ rows: [] }));
    for (const u of who) {
      await pushBlock(u.id, { id, reason, startsAt: start.toISO(), endsAt: endsAt.toISO() }, zone, tenant.name)
        .catch((err) => console.error('google block copy failed', id, err.message));
    }
  })());
  return { id, kind, stylist: st.name, reason, startsAt: start.toISO(), endsAt: endsAt.toISO(), minutes };
}

/**
 * Take a lunch or block off again (Appt. Book, and Karen once confirmed).
 * Anyone but the owner removes only their own, never a salon closure.
 */
export async function removeBlock(tenant, user, rawId, db = null) {
  const q = db ? db.query.bind(db) : query;
  const id = Number(rawId);
  if (!Number.isInteger(id) || id < 1) throw new HttpError(400, 'Block is not valid.');
  // Which Google copies it has, read first: the rows that name them go
  // with the block. They are taken out of Google after the answer.
  const { rows: copies } = await q(
    `SELECT g.staff_user_id, g.event_id, g.calendar_id FROM google_blocks g
       JOIN time_off t ON t.id = g.time_off_id
      WHERE g.time_off_id = $1::int AND t.tenant_id = $2::uuid`,
    [id, tenant.id],
  ).catch(() => ({ rows: [] }));
  const chair = await chairOf(user, db);
  const { rowCount } = await q(
    `DELETE FROM time_off WHERE id = $1::int AND tenant_id = $2::uuid
        AND ($3::uuid[] IS NULL OR stylist_id = ANY($3::uuid[]))`,
    [id, tenant.id, chairIds(chair)],
  );
  if (!rowCount) throw new HttpError(404, 'That block is already gone.');
  if (copies.length) {
    waitUntil(Promise.all(copies.map((c) => dropBlock(c.staff_user_id, c.event_id, c.calendar_id)
      .catch((err) => console.error('google block removal failed', id, err.message)))));
  }
  return { ok: true, id };
}

/**
 * Another stylist's visit, as a stylist who sees only their own chair is
 * shown it (2026-12-15, RJ chose busy times only): when, how long and its
 * processing breaks (the stylist is free in them), and nothing about the
 * client, the service or the price, and no ref, so it cannot be opened,
 * moved or booked over from the console. status 'busy' keeps it out of
 * every check-in, no-show and move rule, which all ask for 'booked'.
 */
function mask(a) {
  return {
    ref: null,
    busyOnly: true,
    startsAt: a.startsAt,
    date: a.date,
    time: a.time,
    endTime: a.endTime,
    durationMin: a.durationMin,
    bufferMin: a.bufferMin,
    breaks: a.breaks,
    status: 'busy',
    service: '',
    stylist: a.stylist,
    stylistSlug: a.stylistSlug,
    stylistRemoved: a.stylistRemoved,
    shown: a.shown,
    guestName: 'Booked',
  };
}

export default handler({
  async GET(req, res) {
    const user = await requireStaff(req);
    const tenant = await tenantForUser(user);
    // A hold that ran out is gone from the book as it is opened.
    await releaseExpiredHolds({ query }, tenant.id).catch((err) => console.error('hold release failed', err.message));
    // When a visit nobody checked in reads "No-show?" (Luis, 2026-12-01).
    const { rows: [np] } = await query("SELECT to_jsonb(tenants) -> 'noshow_policy' AS p FROM tenants WHERE id = $1::uuid", [tenant.id]);
    const afterMin = noShowAfterMin(np?.p);
    // Each stylist's own grace period, where their chair has one (074,
    // 2026-12-11: "cancel window and grace period are NOT salon-wide").
    const { rows: graces } = await query(
      `SELECT slug, to_jsonb(s) -> 'noshow' AS own FROM stylists s
        WHERE s.tenant_id = $1::uuid AND jsonb_typeof(to_jsonb(s) -> 'noshow') = 'object'`, [tenant.id]);
    const afterBy = Object.fromEntries(graces.map((g) => [g.slug, noShowAfterMin(g.own)]));

    const url = new URL(req.url, 'http://localhost');
    const date = url.searchParams.get('date')
      ? requireDate(url.searchParams.get('date'), 'Date')
      : DateTime.now().setZone(tenant.timezone).toISODate();

    // A month is asked for as YYYY-MM. Anything else is treated as a day, so
    // an unparseable month cannot quietly widen the query to a whole year.
    const monthParam = url.searchParams.get('month');
    const month = /^\d{4}-\d{2}$/.test(monthParam || '')
      ? DateTime.fromISO(`${monthParam}-01`, { zone: tenant.timezone })
      : null;
    if (monthParam && (!month || !month.isValid)) {
      throw new HttpError(400, 'Month must look like 2026-09.');
    }

    // The owner sees the whole salon; anyone else only their own chair: its
    // appointments, its blocks, its hours and their own Google column
    // (asked for 2026-11-03, scope.js).
    const chair = await chairOf(user);
    const mine = chairIds(chair);
    // Every stylist's calendar, as busy times only (RJ, 2026-12-15: a
    // dropdown on Appt. Book, "My calendar" by default). Asked for with
    // see=all; for somebody who sees only their own chair, the other chairs
    // come back without anything about the client (`mask` below). The owner
    // already sees everything, so for them it changes nothing.
    const wide = Boolean(chair) && url.searchParams.get('see') === 'all';
    const scope = wide ? null : mine;
    const isMine = (stylistId) => !chair || chair.ids.some((id) => String(id) === String(stylistId));
    const day = DateTime.fromISO(date, { zone: tenant.timezone });
    const from = month ? month.startOf('month') : day.startOf('day');
    const to = month ? month.endOf('month') : day.endOf('day');

    const { rows } = await query(
      `SELECT a.ref, a.stylist_id, a.starts_at, a.duration_min, a.buffer_min, a.status, to_jsonb(a) -> 'breaks' AS breaks, a.channel, a.checked_in_at,
              to_jsonb(a) ->> 'booked_via' AS via,
              COALESCE(NULLIF(btrim(ct.name), ''), a.guest_name) AS guest_name, a.guest_email, a.notes,
              -- The card shows a phone (2026-11-03): the booking's own, else the
              -- client's, since a desk booking by email alone left it empty.
              COALESCE(NULLIF(a.guest_phone, ''), ct.phone, '') AS guest_phone,
              a.price_cents, a.created_at,
              -- The guest's next visit after this one, for the day card.
              (SELECT min(n.starts_at) FROM appointments n
                WHERE n.contact_id = a.contact_id AND n.status = 'booked'
                  AND n.starts_at > a.starts_at) AS next_starts_at,
              -- New client or Returning on the card (Sydaria, 2026-12-12).
              ${firstVisitSql()} AS first_visit,
              s.slug AS stylist_slug, s.name AS stylist_name,
              -- Their chair was removed from the team (022): the column says
              -- so, and offers to move what is still to come (2026-11-04).
              (to_jsonb(s) ->> 'removed_at') IS NOT NULL AS stylist_removed,
              -- Appt. Book shows only team members still on the team with a
              -- calendar connected (asked for 2026-11-04): somebody removed,
              -- or with no calendar, has no column, and their visits are left
              -- off the book, Day and Month and the counts alike. Read here
              -- and filtered after the lunch is placed, which must still see
              -- every booking. The rows are kept, so their tickets stay on
              -- each client's profile.
              ((to_jsonb(s) ->> 'removed_at') IS NULL AND su.id IS NOT NULL
                AND ${GOOGLE_CONNECTED_SQL.replaceAll('to_jsonb(u)', 'to_jsonb(su)')}) AS shown,
              ${visitNameSql()} AS service_name,
              b.name AS booked_by_name,
              ct.id AS contact_id,
              -- Held for the client's card (card on file): the card says
              -- "Awaiting card" until one is saved or the hold runs out.
              to_jsonb(a) ->> 'hold_until' AS hold_until,
              (to_jsonb(a) ->> 'card_pm_id') IS NOT NULL AS has_card
         FROM appointments a
         JOIN stylists s ON s.id = a.stylist_id
         ${chairLoginJoin('s', 'su')}
         JOIN services v ON v.id = a.service_id
         LEFT JOIN staff_users b ON b.id = a.booked_by
         LEFT JOIN contacts ct ON ct.id = a.contact_id
        WHERE a.tenant_id = $1 AND a.starts_at >= $2 AND a.starts_at <= $3
          -- Only appointments of a client who still exists (asked for
          -- 2026-10-31): deleting a client takes theirs off Appt. Book too.
          -- Deleting sets contact_id to NULL (the foreign key's ON DELETE SET
          -- NULL) and cancels what was still to come; the rows are kept, only
          -- not shown. A booking with no client at all is left off with them:
          -- every booking has been given one since contactFor (booking.js).
          AND ct.id IS NOT NULL
          AND ($4::uuid[] IS NULL OR a.stylist_id = ANY($4::uuid[]))
          -- Another chair's cancelled visits are nothing to them.
          AND (NOT $5::boolean OR a.status <> 'cancelled' OR a.stylist_id = ANY($6::uuid[]))
        ORDER BY a.starts_at, s.sort_order`,
      [tenant.id, from.toISO(), to.toISO(), scope, wide, mine || []],
    );

    const appointments = rows.map((r) => {
      const starts = DateTime.fromJSDate(new Date(r.starts_at)).setZone(tenant.timezone);
      return {
        ref: r.ref,
        startsAt: r.starts_at,
        // The date on the salon's clock, so the month grid puts a late
        // appointment in the right cell regardless of the viewer's timezone.
        date: starts.toISODate(),
        time: starts.toFormat('h:mm a'),
        endTime: starts.plus({ minutes: r.duration_min }).toFormat('h:mm a'),
        durationMin: r.duration_min,
        bufferMin: r.buffer_min || 0,
        // Processing breaks, [minutes from the start, minutes long]: the
        // stylist is free in them, so the day draws them open and bookable.
        breaks: cleanBreaks(r.breaks, r.duration_min),
        status: r.status,
        channel: r.channel,
        via: r.via || null,
        checkedInAt: r.checked_in_at,
        service: r.service_name,
        stylist: r.stylist_name,
        stylistSlug: r.stylist_slug,
        stylistRemoved: Boolean(r.stylist_removed),
        shown: r.shown === true,
        guestName: r.guest_name,
        guestEmail: r.guest_email,
        guestPhone: r.guest_phone,
        notes: r.notes,
        price: r.price_cents == null ? null : r.price_cents / 100,
        bookedBy: r.booked_by_name,
        contactId: r.contact_id,
        createdAt: r.created_at,
        nextStartsAt: r.next_starts_at,
        firstVisit: r.first_visit,
        awaitingCard: r.status === 'booked' && Boolean(r.hold_until) && !r.has_card
          && new Date(r.hold_until).getTime() > Date.now(),
      };
    }).map((a, i) => (isMine(rows[i].stylist_id) ? a : mask(a)));

    // Lunch and blocks. The month (and the Week view, which asks for its
    // month) gets them too since 2026-11-09: the open time it shows between
    // appointments must leave out what is blocked.
    let blocks = [];
    {
      const { rows: off } = await query(
        `SELECT t.id, lower(t.during) AS from_ts, upper(t.during) AS to_ts, t.reason,
                s.slug AS stylist_slug, t.stylist_id
           FROM time_off t
           LEFT JOIN stylists s ON s.id = t.stylist_id
          WHERE t.tenant_id = $1::uuid
            AND t.during && tstzrange($2::timestamptz, $3::timestamptz, '[]')
            -- Their own blocks and the salon-wide closures, which are theirs too.
            AND ($4::uuid[] IS NULL OR t.stylist_id IS NULL OR t.stylist_id = ANY($4::uuid[]))
          ORDER BY lower(t.during)`,
        [tenant.id, from.toISO(), to.toISO(), scope],
      );
      blocks = off.map((b) => {
        const kind = /lunch|break/i.test(b.reason) ? 'lunch' : 'block';
        // Another chair's block: when, not why, and nothing to remove.
        if (b.stylist_id && !isMine(b.stylist_id)) {
          return { id: b.id, stylistSlug: b.stylist_slug, startsAt: b.from_ts, endsAt: b.to_ts, kind, reason: null, busyOnly: true };
        }
        return {
          id: b.id,
          stylistSlug: b.stylist_slug,      // null: the whole salon is closed
          startsAt: b.from_ts,
          endsAt: b.to_ts,
          kind,
          reason: b.reason,
        };
      });
    }

    // Each stylist's working hours that day, for the day view only (asked
    // for 2026-10-31): the grid greys out the time outside them and will
    // not book there. The same stylist_hours rows availability.js offers
    // from, so the grid, the desk's booking form and the website agree. A
    // stylist with no hours that day is listed with none: off all day.
    // Somebody with no chair is not listed, and their column is not greyed.
    let hours = {};
    const lunch = {};
    const lunchOff = new Set();
    if (!month) {
      const { rows: shifts } = await query(
        `SELECT s.slug, to_char(h.starts_at, 'HH24:MI') AS opens, to_char(h.ends_at, 'HH24:MI') AS closes,
                COALESCE(to_jsonb(u) -> 'services', to_jsonb(s) -> 'service_details', '{}'::jsonb) AS details
           FROM stylists s
           LEFT JOIN staff_users u ON u.id = s.staff_user_id
           LEFT JOIN stylist_hours h ON h.stylist_id = s.id AND h.weekday = $2::int
          WHERE s.tenant_id = $1::uuid AND s.active
            AND ($3::uuid[] IS NULL OR s.id = ANY($3::uuid[]))
          ORDER BY s.slug, h.starts_at`,
        [tenant.id, day.weekday % 7, scope],
      ).catch(() => ({ rows: [] }));
      const mins = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
      for (const r of shifts) {
        hours[r.slug] ||= [];
        if (r.opens && r.closes) hours[r.slug].push([mins(r.opens), mins(r.closes)]);
        if (!flexLunchOn(r.details)) lunchOff.add(r.slug);
      }

      // Where each stylist's flexible lunch falls today (timing.js): the
      // earliest half hour left free between 11 and 1, around their
      // bookings and blocks, drawn on the grid as a dashed band. It is not
      // a block: a booking may take that time and the lunch moves, which is
      // the rule availability.js applies when it offers times. None for a
      // stylist who switched it off, who has a lunch put on by hand that
      // day, or whose bookings already leave no room.
      const onDay = (iso) => {
        const t = DateTime.fromJSDate(new Date(iso)).setZone(tenant.timezone);
        if (t < day.startOf('day')) return 0;
        if (t > day.endOf('day')) return 24 * 60;
        return t.hour * 60 + t.minute;
      };
      for (const [slug, list] of Object.entries(hours)) {
        if (!list.length || lunchOff.has(slug)) continue;
        if (blocks.some((b) => b.stylistSlug === slug && b.kind === 'lunch')) continue;
        const windows = list.map(([a, b]) => [Math.max(LUNCH.from, a), Math.min(LUNCH.to, b)])
          .filter(([a, b]) => b - a >= LUNCH.minutes);
        if (!windows.length) continue;
        const taken = [
          ...appointments.filter((a) => a.stylistSlug === slug && a.status !== 'cancelled')
            .flatMap((a) => {
              const s0 = onDay(a.startsAt);
              const visit = { durationMin: a.durationMin, bufferMin: a.bufferMin, breaks: a.breaks };
              return [...workSpans(visit), ...cleanDown(visit)].map(([x, y]) => [s0 + x, s0 + y]);
            }),
          ...blocks.filter((b) => !b.stylistSlug || b.stylistSlug === slug)
            .map((b) => [onDay(b.startsAt), onDay(b.endsAt)]),
        ];
        const at = lunchGap(windows, taken, LUNCH.minutes);
        if (at != null) lunch[slug] = [at, at + LUNCH.minutes];
      }
    }

    // Google, for the day view only, one call per connected person, side by
    // side. A person whose Google refuses still gets their column, saying so,
    // rather than an empty one that reads as a free day.
    let team = [];
    // Signed in with Google (needs the site's OAuth client), or connected by
    // the calendar's private iCal address (google-ics.js). Through to_jsonb
    // so this still runs before migrations 010 and 018.
    if (!month) {
      const { rows: linked } = await query(
        `SELECT u.id, u.name, u.role, u.avatar,
                to_jsonb(u) ->> 'google_email' AS google_email,
                (to_jsonb(u) ->> 'google_refresh_token') IS NOT NULL AS signed_in,
                to_jsonb(u) ->> 'google_ics' AS google_ics,
                s.slug AS stylist_slug, to_jsonb(s) ->> 'photo' AS photo
           FROM staff_users u
           -- Their chair, or the chair without a login that is theirs
           -- (chairLoginSql): Dina's Owner login and her "Dina Lara" chair.
           LEFT JOIN LATERAL (
             SELECT cs.* FROM stylists cs WHERE ${chairLoginSql('cs', 'u')}
              ORDER BY (cs.staff_user_id = u.id) DESC NULLS LAST LIMIT 1) s ON true
          WHERE u.tenant_id = $1::uuid AND u.status = 'active'
            AND ((to_jsonb(u) ->> 'google_refresh_token') IS NOT NULL
                 OR (to_jsonb(u) ->> 'google_ics') IS NOT NULL)
            -- Only their own column for anyone but the owner.
            AND ($2::boolean OR u.id = $3::uuid)
            -- The agency's logins take no appointments, so have no column.
            AND ${notAgencySql('u')}
          ORDER BY u.name`,
        [tenant.id, !chair || wide, user.id],
      ).catch(() => ({ rows: [] }));
      team = await Promise.all(linked.map(async (u) => {
        const col = {
          id: u.id, name: u.name, role: u.role, avatar: u.avatar, photo: u.photo,
          // Which Google account is connected is the person's own detail:
          // shown to them and to the admin, not to every colleague.
          stylistSlug: u.stylist_slug,
          account: u.id === user.id || canManageTeam(user) ? u.google_email : null,
          busy: [], error: null,
        };
        // What their events are called is theirs too (2026-10-31): the
        // person and the admin see the titles, everyone else "Busy".
        const titles = u.id === user.id || canManageTeam(user);
        try {
          // The sign-in first when there is one; the pasted address otherwise.
          const busy = u.signed_in && googleConfigured()
            ? await busyBetween(u.id, from.toISO(), to.toISO(), { titles })
            : u.google_ics
              ? await icsBusyBetween(openLink(u.google_ics), from.toISO(), to.toISO(), tenant.timezone, { titles })
              : null;
          if (busy === null) col.error = 'Google disconnected. Connect it again from their profile.';
          else col.busy = busy;
        } catch (err) {
          console.error('google busy failed', u.id, err.message);
          // Said plainly when Google says why (2026-11-04): an account with
          // no Google Calendar is not a moment's outage, and "try again"
          // left the salon retrying for days.
          col.error = calendarProblem(err) === 'no_calendar'
            ? `${u.id === user.id || canManageTeam(user) ? (u.google_email || 'This Google account') : 'Their Google account'} has no Google Calendar yet. `
              + 'Open calendar.google.com with it once, or reconnect with the account used for the calendar. No online times are offered until then.'
            : 'Google did not answer. Try again in a moment.';
        }
        return col;
      }));
    }

    const week = await salonWeek({ query }, tenant.id).catch(() => null);

    // Each stylist on the book's hours for every weekday (Sunday first), for
    // the Week view's open time between appointments (asked for 2026-11-09).
    // The same stylist_hours the Day view greys out from and availability.js
    // offers from, and only those the book shows (a login with a calendar,
    // still on the team: `shown` above), within this person's own chair.
    let weekHours;
    if (month) {
      weekHours = {};
      const { rows: wk } = await query(
        `SELECT s.slug, s.name, h.weekday, to_char(h.starts_at, 'HH24:MI') AS opens, to_char(h.ends_at, 'HH24:MI') AS closes
           FROM stylists s
           ${chairLoginJoin('s', 'su')}
           LEFT JOIN stylist_hours h ON h.stylist_id = s.id
          WHERE s.tenant_id = $1::uuid AND s.active
            AND (to_jsonb(s) ->> 'removed_at') IS NULL AND su.id IS NOT NULL
            AND ${GOOGLE_CONNECTED_SQL.replaceAll('to_jsonb(u)', 'to_jsonb(su)')}
            AND ($2::uuid[] IS NULL OR s.id = ANY($2::uuid[]))
          ORDER BY s.slug, h.weekday, h.starts_at`,
        [tenant.id, scope],
      ).catch((err) => { console.warn('diary week hours', err.message); return { rows: [] }; });
      const mins = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
      for (const r of wk) {
        weekHours[r.slug] ||= { name: r.name, days: [[], [], [], [], [], [], []] };
        if (r.weekday != null && r.opens && r.closes) weekHours[r.slug].days[r.weekday].push([mins(r.opens), mins(r.closes)]);
      }
    }

    // Only what Appt. Book shows (2026-11-04): see `shown` above. The lunch
    // above was placed with every booking, as availability places it.
    const onBook = appointments.filter((a) => a.shown);
    for (const a of onBook) delete a.shown;
    // The day's count is of the person's own book, another chair's busy
    // times aside.
    const counted = onBook.filter((a) => !a.busyOnly);

    // The dropdown's choices (2026-12-15): whose calendar is theirs (a
    // stylist's chair, or the owner's own through chairLoginSql: Dina's
    // Owner login and her "Dina Lara" chair), and every calendar the book
    // shows, by the same rule as `shown` above.
    let ownSlugs = chair ? chair.slugs : [];
    if (!chair) {
      const { rows: os } = await query(
        `SELECT s.slug FROM staff_users u
           JOIN LATERAL (SELECT cs.* FROM stylists cs WHERE ${chairLoginSql('cs', 'u')}
                          ORDER BY (cs.staff_user_id = u.id) DESC NULLS LAST LIMIT 1) s ON true
          WHERE u.id = $1::uuid AND s.active`,
        [user.id],
      ).catch(() => ({ rows: [] }));
      ownSlugs = os.map((r) => r.slug);
    }
    const { rows: calRows } = await query(
      `SELECT s.slug, s.name FROM stylists s
         ${chairLoginJoin('s', 'su')}
        WHERE s.tenant_id = $1::uuid AND s.active
          AND (to_jsonb(s) ->> 'removed_at') IS NULL AND su.id IS NOT NULL
          AND ${GOOGLE_CONNECTED_SQL.replaceAll('to_jsonb(u)', 'to_jsonb(su)')}
          AND ${notAgencySql('su')}
        ORDER BY s.sort_order, s.name`,
      [tenant.id],
    ).catch((err) => { console.warn('diary calendars', err.message); return { rows: [] }; });

    return json(res, 200, {
      date,
      // Minutes after a visit's start, with nobody checked in, before its
      // card asks "No-show?" (noShowAfterMin).
      noShowAfterMin: afterMin,
      // The same, per stylist, for those with their own grace period.
      noShowAfterBy: afterBy,
      blocks,
      hours,
      // The salon's working day (salon-hours.js): from the earliest anyone
      // on the team starts to the latest anyone finishes, by the hours set
      // in Settings, Team. The day view shows only that, widened only for
      // something actually booked outside it. Closed when nobody works.
      // Left out while nobody has hours at all (a salon setting up).
      salonHours: month || !week ? undefined : (week[day.weekday % 7] ?? undefined),
      salonClosed: !month && Boolean(week) && week[day.weekday % 7] === null,
      // The same for the whole week (Sunday first), for the month grid: a
      // day nobody works is shaded and takes no dropped appointment.
      salonWeek: week,
      weekHours,
      lunch,
      team,
      month: month ? month.toFormat('yyyy-MM') : null,
      timezone: tenant.timezone,
      today: DateTime.now().setZone(tenant.timezone).toISODate(),
      heading: month
        ? month.toFormat('LLLL yyyy')
        : day.toFormat('cccc d LLLL yyyy'),
      booked: counted.filter((a) => a.status !== 'cancelled').length,
      arriving: counted.filter((a) => a.status === 'booked' && !a.checkedInAt).length,
      mine: ownSlugs,
      calendars: calRows.map((r) => ({ slug: r.slug, name: r.name })),
      appointments: onBook,
    });
  },

  async POST(req, res) {
    assertSameOrigin(req);
    const user = await requireStaff(req);
    const tenant = await tenantForUser(user);
    const body = await readJson(req);
    const block = await addBlock(tenant, user, body);
    return json(res, 201, { ok: true, ...block });
  },

  async DELETE(req, res) {
    assertSameOrigin(req);
    const user = await requireStaff(req);
    const tenant = await tenantForUser(user);
    const body = await readJson(req);
    return json(res, 200, await removeBlock(tenant, user, body.id));
  },
});
