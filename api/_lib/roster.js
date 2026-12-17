/**
 * One list of people, not two.
 *
 * The console has always shown a team: who works here, what they do, what they
 * charge. The booking engine has always read a separate `stylists` table, with
 * its own hours and its own services, maintained by hand in SQL. A salon owner
 * was being asked to keep two lists in step without being told the second one
 * existed, which is why all four stylists ended up deactivated and the booking
 * page had nobody to offer.
 *
 * So the team is the list. A member who takes appointments gets a stylists row
 * linked back to them by staff_user_id -- a column the schema has carried from
 * the start for this purpose. Nothing about the booking side changes: the
 * exclusion constraint, stylist_hours and appointments all still hang off
 * stylists, because moving them would risk double-booking to gain nothing a
 * guest would ever see.
 *
 * Retiring somebody deactivates that row rather than deleting it. Appointments
 * point at it, and a past booking has to keep saying who did the work.
 */
import { isAgency, isSalonDevice, TEAM_ADMIN_ROLES } from './auth.js';
import { HttpError } from './http.js';
import { chairHasLoginSql, stylistLoginSql } from './noshow-chairs.js';
import { moveToChair } from './pay-arrangement.js';
import { withoutOwnPrices } from './timing.js';

/** The switches in the team dialog are the service categories: Skin was
 *  added as a fifth on 2026-11-13 (Luis), for eyebrow and lip waxing. */
export const SERVICE_KINDS = ['cuts', 'treatments', 'color', 'styling', 'skin'];

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** At most this many separate shifts in one day: a morning, an afternoon, an
 *  evening. More than that is a typo rather than a rota. */
const MAX_SHIFTS_PER_DAY = 3;

/**
 * Weekly hours, validated.
 *
 * Returns [{ weekday, starts, ends }] sorted, or throws with a message meant
 * for whoever typed it. Overlapping shifts on one day are rejected rather than
 * merged: they almost always mean two rows were meant to be different days,
 * and silently merging hides that.
 */
export function readHours(value) {
  if (value == null) return null;              // not submitted: leave alone
  if (!Array.isArray(value)) throw new HttpError(400, 'Those hours are not valid.');
  if (value.length > 7 * MAX_SHIFTS_PER_DAY) throw new HttpError(400, 'That is too many shifts.');

  const out = [];
  for (const row of value) {
    const weekday = Number(row?.weekday);
    if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) {
      throw new HttpError(400, 'Those hours name a day that does not exist.');
    }
    const starts = String(row?.starts ?? '').trim();
    const ends = String(row?.ends ?? '').trim();
    if (!TIME.test(starts) || !TIME.test(ends)) {
      throw new HttpError(400, 'Times need to look like 09:00.');
    }
    if (ends <= starts) {
      throw new HttpError(400, 'A shift has to end after it starts.');
    }
    out.push({ weekday, starts, ends });
  }

  out.sort((a, b) => a.weekday - b.weekday || a.starts.localeCompare(b.starts));
  for (let i = 1; i < out.length; i += 1) {
    const prev = out[i - 1];
    const here = out[i];
    if (here.weekday === prev.weekday && here.starts < prev.ends) {
      throw new HttpError(400, 'Two shifts on the same day overlap.');
    }
  }
  const perDay = new Map();
  for (const row of out) perDay.set(row.weekday, (perDay.get(row.weekday) ?? 0) + 1);
  for (const n of perDay.values()) {
    if (n > MAX_SHIFTS_PER_DAY) throw new HttpError(400, 'That is too many shifts in one day.');
  }
  return out;
}

/** A slug that is stable, readable and free within this salon. */
async function freeSlug(client, tenantId, wanted, stylistId) {
  const base = String(wanted || '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
    .slice(0, 40) || 'stylist';
  for (let n = 0; n < 50; n += 1) {
    const slug = n ? `${base}-${n + 1}` : base;
    const { rows } = await client.query(
      'SELECT id FROM stylists WHERE tenant_id = $1 AND slug = $2',
      [tenantId, slug],
    );
    if (!rows[0] || rows[0].id === stylistId) return slug;
  }
  throw new HttpError(409, 'Could not find a free booking name for them.');
}

/**
 * The services they offer, as ids: every service in the kinds they switched
 * on, less any they unticked inside a kind (services.items, 2026-11-02). A
 * service with no entry is offered, so a kind switched on before the list
 * existed still offers everything in it.
 *
 * Plus their own services (045, 2026-11-04), whichever kind they are in:
 * each has its own switch, so it is offered while that is on. Somebody
 * else's own service is never theirs, however their kinds are set; that is
 * the whole difference between one and the salon's list. owner_staff_id is
 * read through to_jsonb so this still runs before 045.
 */
async function serviceIdsFor(client, tenantId, kinds, items = {}, ownerId = null) {
  const { rows } = await client.query(
    `SELECT id, slug, category, to_jsonb(v) ->> 'owner_staff_id' AS owner
       FROM services v
      WHERE tenant_id = $1 AND active
        AND (category = ANY($2::text[]) OR (to_jsonb(v) ->> 'owner_staff_id') = $3::text)`,
    [tenantId, kinds, ownerId],
  );
  return rows.filter((r) => {
    if (items?.[r.slug]?.on === false) return false;
    if (r.owner) return r.owner === ownerId;
    return kinds.includes(r.category);
  }).map((r) => r.id);
}

/**
 * The stylist's own no-show fee (Luis, 2026-12-01), copied from what they
 * typed beside their prices (`services.noShowFee`, dollars; servicesFrom
 * cleans it) onto their chair, where every tenant load reads it
 * (noshow-chairs.js). $0 and empty are both no fee, so no card (Luis via
 * Chief, 2026-12-02): the chair keeps NULL for either, and their own
 * settings keep the 0 they typed. Its own statement under a savepoint, so a
 * database before 069 still saves the rest.
 */
async function keepNoShowFee(client, stylistId, services) {
  if (!services || !Object.hasOwn(services, 'noShowFee')) return;
  const fee = services.noShowFee == null ? 0 : Math.round(Number(services.noShowFee) * 100);
  const cents = fee > 0 ? fee : null;
  await client.query('SAVEPOINT noshow_fee');
  try {
    await client.query('UPDATE stylists SET noshow_fee_cents = $2::int WHERE id = $1', [stylistId, cents]);
    await client.query('RELEASE SAVEPOINT noshow_fee');
  } catch {
    await client.query('ROLLBACK TO SAVEPOINT noshow_fee');
  }
}

/**
 * Bring the booking side into line with one team member.
 *
 * `services` is the object the team dialog already sends: { cuts: { on, price } }.
 * `hours` is null when the caller did not touch them, which is not the same as
 * an empty array -- that means "they work no fixed hours", and clears the lot.
 *
 * Returns the stylist row, or null when this person does not take appointments.
 */
export async function syncStylist(client, tenantId, user, { services, hours, title } = {}) {
  const kinds = SERVICE_KINDS.filter((k) => services?.[k]?.on);
  const ids = await serviceIdsFor(client, tenantId, kinds, services?.items, user.id);
  // The agency's logins are never bookable (isAgency), whatever is switched
  // on; read from the row, since not every caller passes the email.
  const { rows: [who] } = await client.query(
    `SELECT email, role, to_jsonb(u) -> 'pay_arrangement' AS kept_pay,
            coalesce((to_jsonb(u) ->> 'also_stylist')::boolean, true) AS also_stylist
       FROM staff_users u WHERE id = $1::uuid`, [user.id]);
  // An owner or admin takes bookings only with "Also works as a stylist" on
  // (074, Luis via Chief, 2026-12-11: "an Admin can also work as a stylist,
  // as an option"). Read as on before 074, as everyone was then.
  // The salon's device is nobody, so it never has a chair (2026-12-16).
  const device = isSalonDevice(who);
  const switchedOff = device || (TEAM_ADMIN_ROLES.includes(who?.role) && who?.also_stylist === false);
  // A kind switched on, or a service of their own that is on: either puts
  // them on the booking page.
  const takesAppointments = !isAgency(who) && !switchedOff && (kinds.length > 0 || ids.length > 0);

  const { rows: found } = await client.query(
    'SELECT id, slug, active FROM stylists WHERE tenant_id = $1 AND staff_user_id = $2',
    [tenantId, user.id],
  );
  let stylist = found[0] ?? null;

  if (!takesAppointments && switchedOff && stylist?.active) {
    // Switching the option off must not strand clients: their visits would
    // stay on a chair nobody books. Moved first, as removing somebody asks.
    const { rows: [n] } = await client.query(
      "SELECT count(*)::int AS n FROM appointments WHERE stylist_id = $1 AND status = 'booked' AND starts_at > now()",
      [stylist.id]);
    if (n.n > 0) {
      throw new HttpError(409, `${user.name || 'They'} still ${n.n === 1 ? 'has 1 appointment' : `has ${n.n} appointments`} to come. Move ${n.n === 1 ? 'it' : 'them'} to another stylist first${device ? ', then make this the salon device' : ', then switch off "Also works as a stylist"'}.`, 'HAS_APPOINTMENTS');
    }
  }

  if (!takesAppointments) {
    // Off the booking page, still on the team. Their past work keeps its name.
    if (stylist?.active) {
      await client.query('UPDATE stylists SET active = false WHERE id = $1', [stylist.id]);
    }
    return null;
  }

  if (!stylist) {
    const slug = await freeSlug(client, tenantId, user.username || user.name, null);
    const { rows } = await client.query(
      `INSERT INTO stylists (tenant_id, slug, name, title, staff_user_id, active, sort_order)
       VALUES ($1, $2, $3, $4, $5, true,
               COALESCE((SELECT MAX(sort_order) + 1 FROM stylists WHERE tenant_id = $1), 0))
       RETURNING id, slug, active`,
      [tenantId, slug, user.name, String(title || '').slice(0, 120), user.id],
    );
    stylist = rows[0];
  } else {
    await client.query(
      `UPDATE stylists SET name = $2, active = true,
              title = COALESCE($3, title)
        WHERE id = $1`,
      [stylist.id, user.name, title == null ? null : String(title).slice(0, 120)],
    );
  }

  await keepNoShowFee(client, stylist.id, services);
  // The pay the owner chose while adding them, until now without a chair to be on.
  if (who?.kept_pay) await moveToChair(client, tenantId, user.id, who.kept_pay, stylist.id);

  // Services: replace wholesale. Working out the difference would save two
  // statements and cost the certainty that the table says what the switches say.
  await client.query('DELETE FROM stylist_services WHERE stylist_id = $1', [stylist.id]);
  if (ids.length) {
    await client.query(
      `INSERT INTO stylist_services (stylist_id, service_id)
       SELECT $1, unnest($2::uuid[])`,
      [stylist.id, ids],
    );
  }

  if (hours) {
    await client.query('DELETE FROM stylist_hours WHERE stylist_id = $1', [stylist.id]);
    if (hours.length) {
      await client.query(
        `INSERT INTO stylist_hours (stylist_id, weekday, starts_at, ends_at)
         SELECT $1, w, s::time, e::time
           FROM unnest($2::int[], $3::text[], $4::text[]) AS t(w, s, e)`,
        [stylist.id, hours.map((h) => h.weekday), hours.map((h) => h.starts), hours.map((h) => h.ends)],
      );
    }
  }

  return stylist;
}

/** The weekly hours for a team member, for the dialog to show. */
export async function hoursFor(client, tenantId, staffUserId) {
  const { rows } = await client.query(
    `SELECT h.weekday,
            to_char(h.starts_at, 'HH24:MI') AS starts,
            to_char(h.ends_at, 'HH24:MI') AS ends
       FROM stylist_hours h
       JOIN stylists s ON s.id = h.stylist_id
      WHERE s.tenant_id = $1 AND s.staff_user_id = $2
      ORDER BY h.weekday, h.starts_at`,
    [tenantId, staffUserId],
  );
  return rows;
}

/**
 * Stylists who take appointments but do not sign in.
 *
 * Not everyone who stands behind a chair wants a console login, and the four
 * at Synergy have never had one. Until now the only route onto the booking
 * page was to be a team member, which left them invisible: deactivated rows
 * nobody could reach, and a booking page with nobody to offer.
 *
 * They are the same `stylists` rows, just without a staff_user_id, so the
 * booking engine neither knows nor cares about the difference.
 */
export async function listStandalone(client, tenantId) {
  const { rows } = await client.query(
    `SELECT s.id, s.slug, s.name, s.title, s.active,
            COALESCE((SELECT jsonb_agg(jsonb_build_object(
                        'weekday', h.weekday,
                        'starts', to_char(h.starts_at, 'HH24:MI'),
                        'ends', to_char(h.ends_at, 'HH24:MI'))
                      ORDER BY h.weekday, h.starts_at)
                 FROM stylist_hours h WHERE h.stylist_id = s.id), '[]'::jsonb) AS hours,
            COALESCE((SELECT jsonb_agg(DISTINCT v.category)
                 FROM stylist_services ss JOIN services v ON v.id = ss.service_id
                WHERE ss.stylist_id = s.id), '[]'::jsonb) AS categories,
            -- Through to_jsonb so this still runs before migration 023.
            to_jsonb(s) -> 'service_details' AS details,
            -- Whether it still has a login for fees: an owner's or admin's
            -- matched by first name, as Dina's chair is (noshow-chairs.js).
            EXISTS (SELECT 1 FROM staff_users u WHERE u.tenant_id = s.tenant_id AND ${stylistLoginSql('s', 'u')}) AS fee_login
       FROM stylists s
      WHERE s.tenant_id = $1 AND s.staff_user_id IS NULL
        -- A removed member's row has no login either, but it is history
        -- (kept for its appointments), not somebody on the team. Through
        -- to_jsonb so this still runs before migration 022.
        AND (to_jsonb(s) ->> 'removed_at') IS NULL
      ORDER BY s.active DESC, s.sort_order, s.name`,
    [tenantId],
  );
  return rows.map((r) => ({
    id: `st_${r.id}`,
    noLogin: true,
    // Its own no-show fee box shows in the Team window only then: no fee
    // for a stylist until they have a login (Luis via Chief, 2026-12-01).
    feeLogin: Boolean(r.fee_login),
    name: r.name,
    title: r.title || '',
    bookable: r.active,
    hours: r.hours ?? [],
    // Back into the shape the team dialog's switches speak. Whether a kind is
    // on is what the booking engine reads (stylist_services); the price,
    // length and notes beside it are kept in service_details.
    services: {
      ...Object.fromEntries(SERVICE_KINDS.map((k) => [k, {
        ...(r.details?.[k] || {}), on: (r.categories ?? []).includes(k),
      }])),
      // The one set of notes for clients, shared by every service.
      notes: typeof r.details?.notes === 'string' ? r.details.notes : undefined,
      // Each service's own offer and length (2026-11-02).
      items: r.details?.items && typeof r.details.items === 'object' ? r.details.items : {},
    },
    stylistSlug: r.slug,
  }));
}

/**
 * Save one of them. Same rules as a team member: the switches decide whether a
 * guest can book them, and turning them all off retires the row rather than
 * deleting it, because appointments point at it.
 */
export async function syncStandalone(client, tenantId, stylistId, { services: sent, hours } = {}) {
  const { rows } = await client.query(
    `SELECT id, slug, ${chairHasLoginSql('s')} AS has_login
       FROM stylists s WHERE id = $1 AND tenant_id = $2 AND staff_user_id IS NULL
        AND (to_jsonb(s) ->> 'removed_at') IS NULL`,
    [stylistId, tenantId],
  );
  if (!rows[0]) throw new HttpError(404, 'That stylist is not on this team.');
  // Nothing is set up for a stylist until they have a login, no service
  // prices and no no-show fee (Luis via Chief, 2026-12-02): what is sent for
  // a chair without one keeps its services, minutes and notes only. A chair
  // matched to an owner's login by name (Dina's) has one.
  const services = sent && !rows[0].has_login ? withoutOwnPrices(sent) : sent;

  const kinds = SERVICE_KINDS.filter((k) => services?.[k]?.on);
  await client.query('UPDATE stylists SET active = $2 WHERE id = $1', [stylistId, kinds.length > 0]);
  if (services) {
    // Its own statement, so turning a stylist on still works on a database
    // that has not had migration 023 yet.
    await client.query('SAVEPOINT details');
    try {
      await client.query('UPDATE stylists SET service_details = $2::jsonb WHERE id = $1', [stylistId, JSON.stringify(services)]);
      await client.query('RELEASE SAVEPOINT details');
    } catch {
      await client.query('ROLLBACK TO SAVEPOINT details');
    }
    // A chair with no login has no fee either: cleared, whatever was kept.
    await keepNoShowFee(client, stylistId, rows[0].has_login ? services : { noShowFee: null });
  }

  const ids = await serviceIdsFor(client, tenantId, kinds, services?.items);
  await client.query('DELETE FROM stylist_services WHERE stylist_id = $1', [stylistId]);
  if (ids.length) {
    await client.query(
      'INSERT INTO stylist_services (stylist_id, service_id) SELECT $1, unnest($2::uuid[])',
      [stylistId, ids],
    );
  }

  if (hours) {
    await client.query('DELETE FROM stylist_hours WHERE stylist_id = $1', [stylistId]);
    if (hours.length) {
      await client.query(
        `INSERT INTO stylist_hours (stylist_id, weekday, starts_at, ends_at)
         SELECT $1, w, s::time, e::time
           FROM unnest($2::int[], $3::text[], $4::text[]) AS t(w, s, e)`,
        [stylistId, hours.map((h) => h.weekday), hours.map((h) => h.starts), hours.map((h) => h.ends)],
      );
    }
  }
  return { id: stylistId, bookable: kinds.length > 0 };
}
