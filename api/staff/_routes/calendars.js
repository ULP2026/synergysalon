/**
 * GET  /api/staff/calendars — the signed-in user's own calendar link.
 * POST /api/staff/calendars — { action: 'regenerate' }
 *
 * Yours and nobody else's. The first version listed every stylist's link on
 * one page so an owner could hand them out, which meant anybody who opened
 * Settings could read the whole team's diaries from their own phone. A
 * calendar link is a credential; there is no id in this request for the same
 * reason there is none in the profile route.
 *
 * A stylist gets their own appointments. Somebody with no chair -- an owner,
 * the front desk -- gets the whole shop's day, which is what they are trying
 * to see anyway.
 */
import { DateTime } from 'luxon';

import { assertSameOrigin, canManageTeam, notOnDevice, requireStaff } from '../../_lib/auth.js';
import { query } from '../../_lib/db.js';
import { HttpError, handler, json, readJson, requireString } from '../../_lib/http.js';
import { busyBetween, disconnectGoogle, googleConfigured } from '../../_lib/google.js';
import {
  checkIcsLink, icsBusyBetween, openLink, parseIcsLink, readIcsLink, sealLink,
} from '../../_lib/google-ics.js';
import { tenantForUser } from '../../_lib/tenant.js';

function hostOf(req) {
  return String(req.headers['x-forwarded-host'] || req.headers.host || '').split(':')[0];
}

/**
 * The links a Connect button needs.
 *
 * Each provider has its own way of being handed a subscription URL, and each
 * is better than telling somebody to find "add calendar from URL" in a
 * settings menu they have never opened. webcal:// is what makes Apple
 * subscribe rather than download a one-off copy that never updates again.
 */
function connectLinks(req, token) {
  const host = hostOf(req);
  const proto = host.startsWith('localhost') ? 'http' : 'https';
  const url = `${proto}://${host}/calendar/${token}.ics`;
  const webcal = `webcal://${host}/calendar/${token}.ics`;
  return {
    url,
    webcal,
    google: `https://calendar.google.com/calendar/r?cid=${encodeURIComponent(webcal)}`,
    apple: webcal,
  };
}

/**
 * Which calendar service came for the feed, as far as the user agent says.
 *
 * Deliberately a guess rather than a fact. Google identifies itself clearly,
 * Apple's devices less so, and anything unrecognised is reported as
 * "a calendar app" instead of being forced into one of three boxes.
 * Outlook has no row of its own any more (removed on request), so a fetch
 * from it lights "Other calendar apps", which is how it would be added now.
 */
function providerFrom(agent) {
  const a = String(agent || '');
  if (/Google/i.test(a)) return 'google';
  if (/CalendarAgent|Mac OS X|iOS|iPhone|iPad|dataaccessd/i.test(a)) return 'apple';
  return a ? 'other' : null;
}

/**
 * What the private link holds, as api/calendar.js answers it: the whole
 * salon's only for the owner and admins with no chair of their own.
 */
async function mine(user) {
  const all = canManageTeam(user);
  const { rows } = await query(
    `SELECT u.calendar_token, u.name,
            u.calendar_last_fetch, u.calendar_fetches, u.calendar_last_agent,
            u.google_email, u.google_connected_at,
            to_jsonb(u) ->> 'google_ics' AS google_ics,
            to_jsonb(u) ->> 'google_problem' AS google_problem,
            s.id AS stylist_id, s.name AS stylist_name,
            count(a.id) FILTER (
              WHERE a.status = 'booked' AND a.starts_at >= now()
            )::int AS upcoming
       FROM staff_users u
       LEFT JOIN stylists s ON s.id = (SELECT x.id FROM stylists x WHERE x.staff_user_id = u.id ORDER BY x.active DESC, x.id LIMIT 1)
                         AND (s.active OR NOT $2::boolean)
       LEFT JOIN appointments a
              ON a.tenant_id = u.tenant_id
             AND (a.stylist_id = s.id OR (s.id IS NULL AND $2::boolean))
      WHERE u.id = $1
      -- Grouped by the primary keys, so every other column of either table
      -- comes along without being listed. Naming them individually is how
      -- this broke: three columns were added to the SELECT and the GROUP BY
      -- was left behind.
      GROUP BY u.id, s.id`,
    [user.id, all],
  );
  return rows[0] ?? null;
}

/** Whether a person's Google Calendar is on Appt. Book, and as whom. */
export function googleStatus(row) {
  const signedIn = Boolean(row.google_email || row.google_connected_at);
  const link = parseIcsLink(openLink(row.google_ics));
  return {
    available: googleConfigured(),
    connected: signedIn || Boolean(link),
    via: signedIn ? 'google' : link ? 'link' : null,
    account: row.google_email || link?.account || null,
    since: row.google_connected_at,
    // Why it cannot be read, when Google said so (google.js). Only for a
    // sign-in: a pasted address has nothing to set up.
    problem: signedIn ? (row.google_problem || null) : null,
  };
}

/**
 * Whose calendar an action is for: yourself, or (the owner and the support
 * login, canManageTeam) a member of your own salon named in the body.
 */
async function targetOf(user, member) {
  if (!member || member === user.id) return user.id;
  if (!canManageTeam(user)) {
    throw new HttpError(403, 'Only the owner can change somebody else’s calendar.');
  }
  const { rows } = /^[0-9a-f-]{36}$/.test(String(member))
    ? await query('SELECT id FROM staff_users WHERE id = $1::uuid AND tenant_id = $2::uuid',
      [member, user.tenant_id])
    : { rows: [] };
  if (!rows[0]) throw new HttpError(404, 'That team member was not found.');
  return rows[0].id;
}

/**
 * The coming seven days of somebody's Google Calendar, busy times only, for
 * Working hours in the team member window: what their week really looks like
 * beside the hours they are offered at. The same two sources as the day view
 * (diary.js): the sign-in first, the pasted address otherwise.
 */
async function weekBusy(targetId, tenant) {
  const { rows } = await query(
    `SELECT u.id, to_jsonb(u) ->> 'google_email' AS google_email,
            to_jsonb(u) ->> 'google_connected_at' AS google_connected_at,
            (to_jsonb(u) ->> 'google_refresh_token') IS NOT NULL AS signed_in,
            to_jsonb(u) ->> 'google_ics' AS google_ics
       FROM staff_users u WHERE u.id = $1::uuid`,
    [targetId],
  );
  const u = rows[0];
  if (!u) throw new HttpError(404, 'That team member was not found.');
  const google = googleStatus(u);
  const from = DateTime.now().setZone(tenant.timezone).startOf('day');
  const to = from.plus({ days: 7 });
  const days = Array.from({ length: 7 }, (_, i) => {
    const d = from.plus({ days: i });
    // Luxon counts Monday as 1 and Sunday as 7; the rota counts Sunday as 0.
    return { date: d.toISODate(), weekday: d.weekday % 7, busy: [] };
  });
  if (!google.connected) return { google, days, error: null };
  let busy;
  try {
    busy = u.signed_in && googleConfigured()
      ? await busyBetween(u.id, from.toISO(), to.toISO())
      : u.google_ics
        ? await icsBusyBetween(openLink(u.google_ics), from.toISO(), to.toISO(), tenant.timezone)
        : null;
  } catch (err) {
    console.error('week busy failed', u.id, err.message);
    return { google, days, error: 'Google did not answer. Try again in a moment.' };
  }
  if (busy === null) return { google, days, error: 'Google disconnected. Connect it again.' };
  // Each span is cut into the days it touches, as wall-clock HH:MM in the
  // salon's zone, because that is how the hours beside it are written.
  for (const b of busy) {
    const s = DateTime.fromISO(b.startsAt, { zone: tenant.timezone });
    const e = DateTime.fromISO(b.endsAt, { zone: tenant.timezone });
    for (const day of days) {
      const ds = DateTime.fromISO(day.date, { zone: tenant.timezone });
      const de = ds.plus({ days: 1 });
      if (!(s < de && e > ds)) continue;
      const a = s < ds ? ds : s;
      const z = e > de ? de : e;
      day.busy.push({
        allDay: b.allDay || (a.equals(ds) && z.equals(de)),
        starts: a.toFormat('HH:mm'),
        ends: z.equals(de) ? '24:00' : z.toFormat('HH:mm'),
      });
    }
  }
  return { google, days, error: null };
}

export default handler({
  async GET(req, res) {
    // Open during onboarding, which offers connecting their calendar.
    const user = await requireStaff(req, null, { onboarding: true });
    notOnDevice(user);
    const tenant = await tenantForUser(user);
    // ?busy=week[&member=<id>]: the coming week from Google, for Working
    // hours. Somebody else's only for owners and managers, as with connecting.
    const url = new URL(req.url, 'http://localhost');
    if (url.searchParams.get('busy') === 'week') {
      const target = await targetOf(user, url.searchParams.get('member'));
      return json(res, 200, await weekBusy(target, tenant));
    }
    let row = await mine(user);
    // Migration 008 gave a link to everyone who existed then; anyone added
    // since (request access, Add Team Member) has none, and this page was an
    // error for them. Their link is made the first time they look for it.
    if (row && !row.calendar_token) {
      await query(
        `UPDATE staff_users
            SET calendar_token = replace(gen_random_uuid()::text, '-', '')
                              || replace(gen_random_uuid()::text, '-', '')
          WHERE id = $1 AND calendar_token IS NULL`,
        [user.id],
      );
      row = await mine(user);
    }
    if (!row?.calendar_token) throw new HttpError(404, 'No calendar link for this account.');

    return json(res, 200, {
      // What the feed will actually contain, said plainly, because "your
      // calendar" means two different things depending on who is asking.
      scope: row.stylist_id || !canManageTeam(user) ? 'mine' : 'shop',
      label: row.stylist_name || (canManageTeam(user) ? tenant.name : row.name),
      describes: row.stylist_id || !canManageTeam(user)
        ? 'Your own appointments'
        : `Every appointment at ${tenant.name}`,
      upcoming: row.upcoming,
      // "Connected" means a calendar service has actually fetched this feed,
      // not that somebody pressed a button. Nothing else would be true.
      connected: Boolean(row.calendar_last_fetch),
      lastFetch: row.calendar_last_fetch,
      fetches: row.calendar_fetches,
      provider: providerFrom(row.calendar_last_agent),
      // Google is a different kind of connection from the others: it is
      // granted rather than subscribed, so we know for certain whether it is
      // on, and which account it is on.
      // Connected one of two ways: signed in (needs the site's Google
      // client), or by the calendar's private iCal address, pasted in.
      google: googleStatus(row),
      ...connectLinks(req, row.calendar_token),
    });
  },

  async POST(req, res) {
    assertSameOrigin(req);
    // Open during onboarding, which offers connecting their calendar.
    const user = await requireStaff(req, null, { onboarding: true });
    notOnDevice(user);
    const body = await readJson(req);
    const action = requireString(body.action, 'Action', { max: 24 });

    // Revoking Google is its own thing: it does not touch the subscribe link,
    // and the subscribe link's disconnect does not touch Google.
    // An owner or manager can take a team member's off too, from that
    // member's Connect your tools, as they could put it on for them.
    if (action === 'disconnect-google') {
      const target = await targetOf(user, body.member);
      await disconnectGoogle(target);
      // Off Appt. Book whichever way it was on. Not inside disconnectGoogle,
      // which also runs when a sign-in expires and must not drop a pasted
      // address that still works.
      await query('UPDATE staff_users SET google_ics = NULL WHERE id = $1', [target]).catch(() => {});
      return json(res, 200, { disconnected: 'google' });
    }

    // The private iCal address, pasted into Connect your tools. Checked
    // before it is kept: it must be a Google Calendar address, and Google
    // must answer it, so a typo is said now rather than as an empty column.
    if (action === 'google-link') {
      const target = await targetOf(user, body.member);
      const link = readIcsLink(body.link);
      // Why a connect failed goes to the log (never the address itself: it
      // is a credential), so "it won't connect" can be answered from Vercel.
      if (!link.ok) {
        console.warn('google-link refused before fetching:', link.reason.slice(0, 60));
        throw new HttpError(400, link.reason);
      }
      const tenant = await tenantForUser(user);
      const check = await checkIcsLink(link, tenant.timezone);
      if (!check.ok) {
        console.warn('google-link refused by check:', check.why);
        throw new HttpError(400, check.reason);
      }
      await query('UPDATE staff_users SET google_ics = $2 WHERE id = $1', [target, sealLink(link.url)]);
      return json(res, 200, { google: { connected: true, via: 'link', account: link.account } });
    }

    if (action !== 'regenerate') {
      throw new HttpError(400, 'That is not something you can do to a calendar link.');
    }

    const { rows } = await query(
      `UPDATE staff_users
          SET calendar_token = replace(gen_random_uuid()::text, '-', '')
                            || replace(gen_random_uuid()::text, '-', ''),
              -- The old link is dead, so the evidence that something was
              -- subscribed to it is dead with it. Leaving it would show
              -- "Connected" for a URL nothing can reach any more.
              calendar_last_fetch = NULL,
              calendar_fetches = 0,
              calendar_last_agent = NULL
        WHERE id = $1
        RETURNING calendar_token`,
      [user.id],
    );
    if (!rows[0]) throw new HttpError(404, 'That account no longer exists.');

    return json(res, 200, { ...connectLinks(req, rows[0].calendar_token), regenerated: true });
  },
});
