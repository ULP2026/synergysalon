/**
 * The time clock (RJ, 2026-12-11: "we need to record clock in clock out",
 * "we need just to record"). The app records when people paid by the hour
 * start and stop; it works out no pay. See api/_lib/time-clock.js.
 *
 * GET                       : your own clock: whether you use it, your open
 *                             entry, and the week of ?week=YYYY-MM-DD.
 * GET ?team=1&week=         : everybody's week (owner and admins), each
 *                             entry with its history of fixes, plus the
 *                             current team for Add missed entry.
 * GET ?team=1&week=&csv=1   : the same as a CSV for payroll.
 * POST {action:'in'|'out'}  : clock in or out, at the server's time. The
 *                             request never names a time: a phone with the
 *                             wrong clock must not decide when someone
 *                             started. One open entry per person is the
 *                             database's rule (075), so two devices or a
 *                             double tap cannot open two.
 * PATCH {id, date, start, end, endDate?, reason}         : fix an entry.
 * PATCH {staffUserId, date, start, end, endDate?, reason}: add a missed one.
 *                             Owner and admins; a reason always; every
 *                             change kept in time_entry_changes. No delete.
 *
 * Times in a PATCH are the salon's local date and HH:MM; an end on the next
 * day is sent with endDate.
 */
import { assertSameOrigin, canManageTeam, isAgency, requireStaff } from '../../_lib/auth.js';
import { UNIQUE_VIOLATION, query, transaction } from '../../_lib/db.js';
import { ensureSchema } from '../../_lib/ensure-schema.js';
import { HttpError, handler, json, readJson, requireString } from '../../_lib/http.js';
import { tenantForUser } from '../../_lib/tenant.js';
import {
  crossesDay, csvFor, dayOf, entryMinutes, localToInstant, summarize, weekOf,
} from '../../_lib/time-clock.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function shape(r, zone) {
  return {
    id: r.id,
    startedAt: r.started_at,
    endedAt: r.ended_at,
    minutes: entryMinutes(r.started_at, r.ended_at),
    day: dayOf(r.started_at, zone),
    source: r.source,
    // A closed entry that ends on a later day (a likely forgotten
    // clock-out), and an open one from an earlier day: shown, never changed.
    overnight: Boolean(r.ended_at) && crossesDay(r.started_at, r.ended_at, zone),
    stale: !r.ended_at && crossesDay(r.started_at, null, zone),
    ...(r.fixed !== undefined ? { fixed: Boolean(r.fixed) } : {}),
  };
}

/** Whether this login uses the clock: marked by the owner, never the agency's. */
async function clockOn(user) {
  if (isAgency(user)) return false;
  const { rows } = await query(
    "SELECT coalesce((to_jsonb(u) ->> 'time_clock')::boolean, false) AS on FROM staff_users u WHERE id = $1::uuid",
    [user.id]);
  return Boolean(rows[0]?.on);
}

async function openOf(userId, zone) {
  const { rows } = await query(
    'SELECT id, started_at FROM time_entries WHERE staff_user_id = $1::uuid AND ended_at IS NULL', [userId]);
  return rows[0] ? {
    id: rows[0].id, startedAt: rows[0].started_at,
    // Open since an earlier day: a forgotten clock-out.
    stale: crossesDay(rows[0].started_at, null, zone),
  } : null;
}

async function ownWeek(user, tenant, url) {
  const zone = tenant.timezone;
  const w = weekOf(url.searchParams.get('week'), zone);
  const { rows } = await query(
    `SELECT e.*, EXISTS (SELECT 1 FROM time_entry_changes c WHERE c.entry_id = e.id) AS fixed
       FROM time_entries e
      WHERE e.tenant_id = $1::uuid AND e.staff_user_id = $2::uuid
        AND e.started_at >= $3::timestamptz AND e.started_at < $4::timestamptz
      ORDER BY e.started_at`,
    [tenant.id, user.id, w.from.toISO(), w.to.toISO()]);
  const entries = rows.map((r) => shape(r, zone));
  return {
    enabled: await clockOn(user),
    open: await openOf(user.id, zone),
    week: { key: w.key, from: w.from.toISO(), to: w.to.toISO(), entries, totalMin: summarize(entries, zone).totalMin },
  };
}

async function teamWeek(tenant, url) {
  const zone = tenant.timezone;
  const w = weekOf(url.searchParams.get('week'), zone);
  // The week's entries, and any entry still open from before it (a
  // forgotten clock-out is shown until somebody fixes it).
  const { rows } = await query(
    `SELECT e.*, (u.id IS NOT NULL) AS on_team, u.name AS current_name
       FROM time_entries e
       LEFT JOIN staff_users u ON u.id = e.staff_user_id
      WHERE e.tenant_id = $1::uuid
        AND ((e.started_at >= $2::timestamptz AND e.started_at < $3::timestamptz)
             OR (e.ended_at IS NULL AND e.started_at < $3::timestamptz))
      ORDER BY e.started_at`,
    [tenant.id, w.from.toISO(), w.to.toISO()]);
  const ids = rows.map((r) => r.id);
  const { rows: changes } = ids.length ? await query(
    `SELECT entry_id, at, changed_by_name, old_start, old_end, new_start, new_end, reason
       FROM time_entry_changes WHERE entry_id = ANY($1::uuid[]) ORDER BY at`, [ids]) : { rows: [] };
  const history = new Map();
  for (const c of changes) {
    if (!history.has(c.entry_id)) history.set(c.entry_id, []);
    history.get(c.entry_id).push({
      at: c.at, by: c.changed_by_name, oldStart: c.old_start, oldEnd: c.old_end,
      newStart: c.new_start, newEnd: c.new_end, reason: c.reason,
    });
  }
  // The current team: who can be given a missed entry, and who uses the
  // clock with nothing yet this week. Never the agency's login.
  const { rows: members } = await query(
    `SELECT id, name, coalesce((to_jsonb(u) ->> 'time_clock')::boolean, false) AS time_clock, email
       FROM staff_users u
      WHERE tenant_id = $1::uuid AND active AND status = 'active'
      ORDER BY name`, [tenant.id]);
  const team = members.filter((m) => !isAgency(m)).map((m) => ({ id: m.id, name: m.name, timeClock: m.time_clock }));

  const people = new Map();
  const person = (id, name, onTeam, timeClock) => {
    if (!people.has(id)) people.set(id, { staffUserId: id, name, onTeam, timeClock, entries: [] });
    return people.get(id);
  };
  for (const m of team.filter((x) => x.timeClock)) person(m.id, m.name, true, true);
  for (const r of rows) {
    const p = person(r.staff_user_id, r.current_name || r.staff_name, r.on_team,
      Boolean(team.find((m) => m.id === r.staff_user_id)?.timeClock));
    p.entries.push({ ...shape(r, zone), history: history.get(r.id) || [] });
  }
  const list = [...people.values()].map((p) => {
    const s = summarize(p.entries, zone);
    return { ...p, days: s.days, totalMin: s.totalMin, openCount: s.openCount };
  }).sort((a, b) => a.name.localeCompare(b.name));
  return { week: { key: w.key, from: w.from.toISO(), to: w.to.toISO() }, people: list, team };
}

/** The instants a PATCH names, checked: a reason, end after start, nothing ahead of now. */
function readTimes(body, zone, { mayStayOpen }) {
  const reason = requireString(body.reason, 'A reason', { max: 300 });
  const start = localToInstant(body.date, body.start, zone);
  let end = null;
  if (body.end === null || body.end === undefined || body.end === '') {
    if (!mayStayOpen) throw new HttpError(400, 'Please give the clock-out time.');
  } else {
    end = localToInstant(body.endDate || body.date, body.end, zone);
    if (end <= start) throw new HttpError(400, 'The clock-out must be after the clock-in.');
  }
  const now = Date.now();
  if (start.getTime() > now || (end && end.getTime() > now)) {
    throw new HttpError(400, 'Those times have not happened yet.');
  }
  return { reason, start, end };
}

async function assertNoOverlap(client, staffUserId, start, end, exceptId) {
  const { rows } = await client.query(
    `SELECT 1 FROM time_entries
      WHERE staff_user_id = $1::uuid AND ($4::uuid IS NULL OR id <> $4::uuid)
        AND tstzrange(started_at, coalesce(ended_at, 'infinity'::timestamptz))
            && tstzrange($2::timestamptz, coalesce($3::timestamptz, 'infinity'::timestamptz))
      LIMIT 1`,
    [staffUserId, start, end, exceptId]);
  if (rows[0]) throw new HttpError(409, 'That overlaps another entry of theirs. Fix that one first.', 'OVERLAP');
}

export default handler({
  async GET(req, res) {
    const user = await requireStaff(req);
    await ensureSchema();
    const tenant = await tenantForUser(user);
    const url = new URL(req.url, 'http://localhost');
    if (url.searchParams.get('team') !== '1') return json(res, 200, await ownWeek(user, tenant, url));

    if (!canManageTeam(user)) throw new HttpError(403, 'Only the salon owner or an admin can see everyone’s hours.');
    const out = await teamWeek(tenant, url);
    if (url.searchParams.get('csv') !== '1') return json(res, 200, out);

    const people = out.people.map((p) => ({
      name: p.name,
      entries: p.entries.map((e) => ({ ...e, lastReason: e.history.at(-1)?.reason || '' })),
    }));
    res.status(200);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="time-clock-${out.week.key}.csv"`);
    res.setHeader('Cache-Control', 'no-store');
    // The BOM so Excel reads names with accents as written.
    return res.end(`﻿${csvFor(people, tenant.timezone)}`);
  },

  async POST(req, res) {
    assertSameOrigin(req);
    const user = await requireStaff(req);
    await ensureSchema();
    const tenant = await tenantForUser(user);
    const body = await readJson(req);

    if (body.action === 'in') {
      if (!(await clockOn(user))) {
        throw new HttpError(403, 'The time clock is not switched on for you. Ask the salon owner.', 'CLOCK_OFF');
      }
      try {
        await query(
          `INSERT INTO time_entries (tenant_id, staff_user_id, staff_name, started_at, source)
           VALUES ($1::uuid, $2::uuid, $3::text, now(), 'clock')`,
          [tenant.id, user.id, user.name]);
      } catch (err) {
        if (err?.code !== UNIQUE_VIOLATION) throw err;
        const e = new HttpError(409, 'You are already clocked in.', 'ALREADY_IN');
        e.extra = { open: await openOf(user.id, tenant.timezone) };
        throw e;
      }
      return json(res, 200, { ok: true, open: await openOf(user.id, tenant.timezone) });
    }

    if (body.action === 'out') {
      // Allowed even if the clock was switched off since, so nobody is left open.
      const { rows } = await query(
        `UPDATE time_entries SET ended_at = now(), updated_at = now()
          WHERE staff_user_id = $1::uuid AND ended_at IS NULL AND started_at < now()
          RETURNING id`, [user.id]);
      if (!rows[0]) throw new HttpError(409, 'You are not clocked in.', 'NOT_IN');
      return json(res, 200, { ok: true, open: null });
    }

    throw new HttpError(400, 'Clock in or clock out?');
  },

  async PATCH(req, res) {
    assertSameOrigin(req);
    const user = await requireStaff(req);
    if (!canManageTeam(user)) throw new HttpError(403, 'Only the salon owner or an admin can change hours.');
    await ensureSchema();
    const tenant = await tenantForUser(user);
    const zone = tenant.timezone;
    const body = await readJson(req);

    const entry = await transaction(async (client) => {
      if (body.id !== undefined) {
        if (!UUID.test(String(body.id))) throw new HttpError(400, 'Which entry?');
        const { rows: [old] } = await client.query(
          'SELECT * FROM time_entries WHERE id = $1::uuid AND tenant_id = $2::uuid FOR UPDATE', [body.id, tenant.id]);
        if (!old) throw new HttpError(404, 'That entry is not here any more.');
        const { reason, start, end } = readTimes(body, zone, { mayStayOpen: !old.ended_at });
        await assertNoOverlap(client, old.staff_user_id, start, end, old.id);
        const { rows: [row] } = await client.query(
          `UPDATE time_entries SET started_at = $2::timestamptz, ended_at = $3::timestamptz, updated_at = now()
            WHERE id = $1::uuid RETURNING *`, [old.id, start, end]);
        await client.query(
          `INSERT INTO time_entry_changes (tenant_id, entry_id, changed_by, changed_by_name,
                                           old_start, old_end, new_start, new_end, reason)
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::timestamptz, $6::timestamptz, $7::timestamptz, $8::timestamptz, $9::text)`,
          [tenant.id, old.id, user.id, user.name, old.started_at, old.ended_at, start, end, reason]);
        return row;
      }

      if (!UUID.test(String(body.staffUserId || ''))) throw new HttpError(400, 'Whose hours are these?');
      const { rows: [who] } = await client.query(
        "SELECT id, name, email FROM staff_users WHERE id = $1::uuid AND tenant_id = $2::uuid AND active AND status = 'active'",
        [body.staffUserId, tenant.id]);
      if (!who || isAgency(who)) throw new HttpError(400, 'Missed entries can be added only for people on the team.');
      const { reason, start, end } = readTimes(body, zone, { mayStayOpen: false });
      await assertNoOverlap(client, who.id, start, end, null);
      const { rows: [row] } = await client.query(
        `INSERT INTO time_entries (tenant_id, staff_user_id, staff_name, started_at, ended_at, source)
         VALUES ($1::uuid, $2::uuid, $3::text, $4::timestamptz, $5::timestamptz, 'owner') RETURNING *`,
        [tenant.id, who.id, who.name, start, end]);
      await client.query(
        `INSERT INTO time_entry_changes (tenant_id, entry_id, changed_by, changed_by_name, new_start, new_end, reason)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::timestamptz, $6::timestamptz, $7::text)`,
        [tenant.id, row.id, user.id, user.name, start, end, reason]);
      return row;
    });

    return json(res, 200, { ok: true, entry: shape(entry, zone) });
  },
});

