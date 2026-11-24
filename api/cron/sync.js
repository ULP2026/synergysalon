/**
 * GET /api/cron/sync: the daily catch-up for stylists' Google Calendars.
 *
 * Every booking, move and cancellation already copies itself to the stylist's
 * Google Calendar the moment it happens (google-mirror.js). This puts right
 * whatever failed there -- Google slow to answer, a token mid-refresh -- so a
 * copy that missed is at most a day behind.
 *
 * It used to drain sync_outbox into CENTRO as well. That was switched off on
 * 21 October 2026 at the salon's request: no client details, bookings or
 * changes are sent to CENTRO any more, from anywhere. The table stays, with
 * the jobs it holds, as the record of what was sent before then; nothing
 * writes to it or reads its pending rows. The path keeps its name so the
 * schedule in vercel.json is untouched.
 */
import { releaseExpiredHolds } from '../_lib/card-hold.js';
import { query } from '../_lib/db.js';
import { mergeIntoMain } from '../_lib/google.js';
import { mirrorToGoogle } from '../_lib/google-mirror.js';
import { handler, json } from '../_lib/http.js';

/** Enough for a day's bookings at several salons, in one run a day. */
const DAILY_LIMIT = 200;

export default handler({
  async GET(req, res) {
    const secret = process.env.CRON_SECRET;
    if (secret && req.headers.authorization !== `Bearer ${secret}`) {
      return json(res, 401, { error: 'Unauthorized' });
    }
    // Anyone still on the calendar the app used to make is moved into their
    // main one first (2026-11-06), so the copies below land there.
    const { rows: apart } = await query(
      `SELECT id FROM staff_users
        WHERE google_calendar_id IS NOT NULL AND google_calendar_id <> 'primary'
          AND (to_jsonb(staff_users) ->> 'google_refresh_token') IS NOT NULL`,
    ).catch(() => ({ rows: [] }));
    for (const u of apart) {
      await mergeIntoMain(u.id).catch((err) => console.error('merge into main calendar failed', err.message));
    }
    // Holds that ran out without a card, every salon: the time is freed even
    // where nobody has asked for slots since.
    const { rows: salons } = await query('SELECT id FROM tenants WHERE active');
    for (const t of salons) {
      await releaseExpiredHolds({ query }, t.id).catch((err) => console.error('hold release failed', err.message));
    }
    const copied = await mirrorToGoogle({ limit: DAILY_LIMIT });
    // A count only: the response is public when CRON_SECRET is unset.
    return json(res, 200, { googleCopies: copied.length });
  },
});
