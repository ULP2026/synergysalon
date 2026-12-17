/**
 * POST /api/staff/appointment: what the front desk does to a booking.
 * GET  ?ref=: the booking as a ticket -- the whole visit in one place.
 *
 *   check_in | undo_check_in | complete | no_show | cancel | reopen | delete
 *   move ({ start, stylist? }): dragged to a new time or chair on Appt. Book
 *   price ({ prices } or { total }): the price typed on the ticket
 *   services ({ services: [slug...] }): add, remove or change the visit's services
 *   note ({ note, was }): the visit's note, edited whole on the ticket
 *   card-link: a visit held for a card: held again for HOLD_MIN.staff and the
 *              card link sent to the client (sendCardLink, card-codes.js)
 *   card-saved ({ cardConfirmed: true }): the client's card on file, read back
 *              with them, attached to a held visit and the visit confirmed
 *
 * Cancelling is the only action that gives the slot back. A completed or
 * no-show appointment still occupied the stylist's time, and letting the
 * diary re-sell it would rewrite history.
 *
 * Delete is not a tidier cancel. Cancelling is what happened -- the guest
 * called off, and the salon should be able to see that they did. Deleting is
 * for a booking that should never have existed: a test, or a duplicate the
 * system created. It leaves nothing behind, which is why only an owner or a
 * manager may do it.
 */
import { DateTime } from 'luxon';

import { availableSlots } from '../../_lib/availability.js';
import { assertSameOrigin, canManageTeam, requireStaff } from '../../_lib/auth.js';
import { chairIds, chairOf, inChair } from '../../_lib/scope.js';
import { sendCardLink, useSavedCard } from '../../_lib/card-codes.js';
import { HOLD_MIN, publicOrigin } from '../../_lib/card-hold.js';
import { cardFeesOn } from '../../_lib/stripe.js';
import { EXCLUSION_VIOLATION, hasColumn, pool, query, transaction } from '../../_lib/db.js';
import {
  assertNoShowOpen, dropPendingFee, flagFee, hasFee, ticketPayment,
} from '../../_lib/fees.js';
import { mirrorToGoogle, removeGoogleCopies } from '../../_lib/google-mirror.js';
import { sendCancellation, sendReschedule } from '../../_lib/email.js';
import { at, cancelFor, enqueue } from '../../_lib/scheduled.js';
import {
  HttpError, handler, json, readJson, requireDate, requireString,
} from '../../_lib/http.js';
import { assertNotChanged, plainText, readText } from '../../_lib/shared-text.js';
import { tenantForUser } from '../../_lib/tenant.js';
import { CHANGED_AT, firstVisitSql, visitLines, visitLinesSql, visitNameSql } from '../../_lib/visit.js';
import { ticketCheckoutOn } from '../../_lib/visit-money.js';
import { assertUnpaid, clearForDelete, paymentView, paymentsFor } from '../../_lib/visit-pay.js';
import { logChanges } from './contacts.js';

/** Same bar as deleting a contact: this removes history outright. */
const CAN_DELETE = ['owner', 'admin', 'manager'];

/** Asked first, so a database before 071 is not asked about payments it cannot have. */
const hasPayments = (db) => hasColumn('visit_payments', 'appointment_id', db);

/**
 * One visit as a ticket: who, with whom, when, every service on it with its
 * price, and what was paid.
 *
 * The appointment is the reservation in the diary; the ticket is the visit
 * on paper. They are the same row, so the Appt. Book and a client's history
 * open the same thing and cannot disagree.
 *
 * Nothing is filled in that the database does not hold. A visit booked
 * before its services were itemized (migration 031) shows its first service
 * and the visit total, and says it is not itemized, rather than putting the
 * whole price against one line. `transactions` is every payment taken or
 * tried at checkout (visit-pay.js), newest first; `payment` is whether the
 * visit has a card on file and any no-show or late-cancel fee on it (fees.js).
 *
 * `user` is who is looking: the client's next visit is only told from their
 * own chair (2026-12-16), so a stylist never reads another's book from it.
 */
export async function ticketFor(tenant, ref, db = null, user = null) {
  const mine = user ? chairIds(await chairOf(user, db)) : null;
  const { rows } = await (db ? db.query.bind(db) : query)(
    `SELECT a.ref, a.starts_at, a.duration_min, a.status, a.channel, a.checked_in_at,
            to_jsonb(a) ->> 'booked_via' AS via,
            a.cancelled_at, a.created_at, a.price_cents, a.notes, a.contact_id,
            a.guest_name, a.guest_email, a.guest_phone,
            to_jsonb(a) -> 'services' AS lines, to_jsonb(a) -> 'breaks' AS breaks,
            s.name AS stylist_name, s.slug AS stylist_slug,
            ${visitNameSql()} AS service_name, v.slug AS service_slug,
            b.name AS booked_by_name,
            c.name AS contact_name, c.phone AS contact_phone, c.email AS contact_email,
            btrim(COALESCE(to_jsonb(c) ->> 'formula', '')) <> '' AS has_formula,
            a.id AS appt_id, to_jsonb(a) ->> 'card_pm_id' AS card_pm_id,
            to_jsonb(a) ->> 'card_brand' AS card_brand, to_jsonb(a) ->> 'card_last4' AS card_last4,
            to_jsonb(a) -> 'policy' AS policy, to_jsonb(a) ->> 'hold_until' AS hold_until,
            (SELECT min(n.starts_at) FROM appointments n
              WHERE n.contact_id = a.contact_id AND n.status = 'booked'
                AND ($3::uuid[] IS NULL OR n.stylist_id = ANY($3::uuid[]))
                AND n.starts_at > a.starts_at) AS next_starts_at,
            ${firstVisitSql()} AS first_visit
       FROM appointments a
       JOIN stylists s ON s.id = a.stylist_id
       JOIN services v ON v.id = a.service_id
       LEFT JOIN staff_users b ON b.id = a.booked_by
       LEFT JOIN contacts c ON c.id = a.contact_id
      WHERE a.ref = $1::text AND a.tenant_id = $2::uuid`,
    [ref, tenant.id, mine],
  );
  const r = rows[0];
  if (!r) return null;
  const q = db ? db.query.bind(db) : query;
  const { rows: [fee] } = await hasColumn('fee_charges', 'appointment_id', db)
    ? await q('SELECT id, kind, amount_cents, status, error FROM fee_charges WHERE appointment_id = $1::uuid', [r.appt_id])
    : { rows: [] };

  const paid = await hasPayments(db) ? await paymentsFor(r.appt_id, { query: q }) : [];

  const starts = DateTime.fromJSDate(new Date(r.starts_at)).setZone(tenant.timezone);
  // Every service of the visit: itemized when it was booked with its lines
  // (031), else each one named from the visit's record, unpriced (visit.js).
  const saved = Array.isArray(r.lines) && r.lines.length ? r.lines : null;
  const lines = visitLines(saved, r.service_name);

  return {
    ref: r.ref,
    status: r.status,
    checkedInAt: r.checked_in_at,
    cancelledAt: r.cancelled_at,
    startsAt: r.starts_at,
    date: starts.toISODate(),
    time: starts.toFormat('h:mm a'),
    endTime: starts.plus({ minutes: r.duration_min }).toFormat('h:mm a'),
    durationMin: r.duration_min,
    breaks: Array.isArray(r.breaks) ? r.breaks : [],
    channel: r.channel,
    via: r.via || null,
    bookedBy: r.booked_by_name,
    createdAt: r.created_at,
    notes: r.notes,
    // What the pencil beside Notes edits: the note without the app's own lines.
    noteText: splitNote(r.notes).text,
    // Whether the client has a formula kept; the Formula button opens it.
    hasFormula: r.has_formula === true,
    nextStartsAt: r.next_starts_at,
    // New client or Returning (Sydaria, 2026-12-12); null with no client.
    firstVisit: r.first_visit,
    stylist: r.stylist_name,
    stylistSlug: r.stylist_slug,
    // The client as the salon knows them now, else as they were booked.
    contactId: r.contact_id,
    guestName: r.contact_name || r.guest_name,
    guestPhone: r.contact_phone || r.guest_phone,
    guestEmail: r.contact_email || r.guest_email,
    service: lines.map((l) => l.name).join(' + '),
    lines,
    // Which services they are, for editing them on the ticket: the itemized
    // list's own, else the visit's first service.
    serviceSlugs: saved ? saved.map((l) => l?.slug).filter(Boolean) : [r.service_slug],
    itemized: Boolean(saved),
    totalCents: r.price_cents,
    price: r.price_cents == null ? null : r.price_cents / 100,
    // not_tracked for a visit with no policy and no card, as every visit
    // read before card on file; the card is its brand and last 4 only.
    payment: ticketPayment(r, fee || null),
    // Until when the time is held for the client's card ("Awaiting card ·
    // until 3:45 PM"); null once a card is saved, the visit is no longer
    // booked, or the hold has run out (even before it is released).
    holdUntil: r.status === 'booked' && r.hold_until && !r.card_pm_id && new Date(r.hold_until).getTime() > Date.now()
      ? r.hold_until : null,
    transactions: paid.map(paymentView),
  };
}

/**
 * Check in, no-show, done, cancel, reopen or delete one appointment, with
 * the emails, follow-ups and Google copy that go with it. The buttons on
 * the appointment window call it through POST below, and Karen in the app
 * calls it once the person has confirmed (karen-actions.js), so both do
 * exactly the same thing. `via` says which of them it was, for the fee a
 * no-show or a late cancel puts up for review (flagFee, in this same
 * transaction, so the status and its fee commit together or not at all).
 */
export async function applyAppointmentAction(tenant, user, ref, action, { via = 'staff' } = {}) {
  const result = await transaction(async (client) => {
    const { rows } = await client.query(
      `SELECT a.*, s.name AS stylist_name, ${visitNameSql()} AS service_name, ${visitLinesSql()} AS lines
         FROM appointments a
         JOIN stylists s ON s.id = a.stylist_id
         JOIN services v ON v.id = a.service_id
        WHERE a.ref = $1 AND a.tenant_id = $2
        FOR NO KEY UPDATE OF a`,
      [ref, tenant.id],
    );
    const appt = rows[0];
    if (!appt) throw new HttpError(404, 'No appointment with that reference.');

    // Carries the joined names through, so the cancellation email can say
    // what was cancelled without a second query or a value from the client.
    const set = async (sql, params = []) => {
      const r = await client.query(
        `UPDATE appointments SET ${sql}, updated_at = now() WHERE id = $1 RETURNING *`,
        [appt.id, ...params],
      );
      return {
        ...r.rows[0],
        stylist_name: appt.stylist_name,
        service_name: appt.service_name,
        lines: appt.lines,
      };
    };

    const mark = async (sql) => ({ appt: await set(sql) });

    // The ticket offers Check in on a booked visit only. Any other keeps the
    // time it was marked, which is what the client's Activity dates it by.
    const assertBooked = () => {
      if (appt.status === 'booked') return;
      throw new HttpError(409, appt.status === 'cancelled'
        ? 'That appointment is cancelled. Reopen it before checking them in.'
        : 'That visit is already closed, so its check in stays as it was.', 'NOT_BOOKED');
    };

    switch (action) {
      case 'check_in':
        assertBooked();
        return mark('checked_in_at = COALESCE(checked_in_at, now())');
      case 'undo_check_in':
        assertBooked();
        return mark('checked_in_at = NULL');
      case 'complete': {
        // Done after all (a no-show marked by mistake, or a cancel that came
        // in anyway): a fee still waiting for review is not owed.
        const done = await mark("status = 'completed'");
        await dropPendingFee(client, appt.id);
        return done;
      }
      case 'no_show': {
        // Too early only for a visit with a card under a policy that is
        // still waiting for its guest; any other visit is marked as it always
        // was. Both are judged on the row as it was before this change.
        assertNoShowOpen(appt);
        const marked = await mark("status = 'no_show'");
        await flagFee(client, tenant, appt, 'no_show', { userId: user?.id || null, via });
        return marked;
      }

      case 'cancel': {
        if (appt.status === 'cancelled') {
          throw new HttpError(409, 'That appointment is already cancelled.');
        }
        const updated = await set("status = 'cancelled', cancelled_at = now()");
        // Inside the window the guest agreed to, the fee goes up for review,
        // whoever presses Cancel: the desk taking the guest's call is still
        // the guest cancelling late. flagFee judges the window itself, on
        // the row as it was before this change.
        await flagFee(client, tenant, appt, 'late_cancel', { userId: user?.id || null, via });
        return { appt: updated, cancelled: true };
      }

      case 'reopen': {
        if (appt.status !== 'cancelled') {
          throw new HttpError(409, 'That appointment is not cancelled.');
        }
        try {
          // The slot was released when it was cancelled, so somebody else
          // may have taken it in the meantime. The constraint says so.
          const updated = await set("status = 'booked', cancelled_at = NULL");
          await dropPendingFee(client, appt.id);
          return { appt: updated };
        } catch (err) {
          if (err.code === EXCLUSION_VIOLATION) {
            throw new HttpError(409, 'That time has been taken by someone else since it was cancelled.');
          }
          throw err;
        }
      }

      case 'delete': {
        if (!CAN_DELETE.includes(user.role)) {
          throw new HttpError(403, 'Only an owner or a manager can delete an appointment.');
        }
        // A fee row would stop the delete (ON DELETE RESTRICT), but only
        // after the Google copy below had gone, leaving the visit on the book
        // and missing from the stylist's calendar. So it is asked first.
        if (await hasFee(client, appt.id)) {
          throw new HttpError(409, 'This visit has a no-show fee on it; waive or settle it first', 'HAS_FEE');
        }
        if (await hasPayments(client)) await clearForDelete(client, appt.id);
        // Its copy in the stylist's Google Calendar goes first: the record
        // of which event it became is deleted along with it.
        await removeGoogleCopies(appt, appt.service_name);
        await client.query('DELETE FROM appointments WHERE id = $1', [appt.id]);
        return { appt, deleted: true };
      }

      default:
        throw new HttpError(400, `"${action}" is not something you can do to an appointment.`);
    }
  });

  if (result.cancelled && result.appt.guest_email) {
    try {
      await sendCancellation(result.appt, tenant);
    } catch (err) {
      console.error('cancellation email failed for', ref, err);
    }
  }

  // The follow-ups this action starts or stops (M5 to M8). After the
  // transaction, never inside it: a queued email is not worth rolling a
  // status change back for, and scheduled.js swallows its own failures.
  await followUps(action, result.appt, tenant);

  // Inline, for every action, so the stylist's Google copy matches by the
  // time the diary reloads; the daily cron puts right anything that fails.
  await mirrorToGoogle().catch((err) => console.error('google mirror deferred for', ref, err));

  return result;
}

/**
 * The price typed on the ticket (asked for 2026-11-14: "manually edit the
 * price here"). What a stylist entered in their settings is what a visit is
 * booked at; the desk can now say what it actually came to.
 *
 * An itemized visit (031) takes one price per service, `prices`, in cents,
 * in the ticket's order; the total is their sum, and, as when a visit is
 * booked (combineServices), it is priced only when every service is: some
 * typed and some left empty is refused rather than a total that quietly
 * counts the empty ones as nothing. All empty clears the price. A visit
 * booked before itemizing takes only its `total`, since how that split
 * between its services was never recorded.
 *
 * The price is what Home, Finance and Payroll count, so it is kept to the
 * people who see the salon's money (owner, admin, manager, the agency
 * login) and, once payment is taken on the ticket, the stylist whose visit it
 * is, until it is paid for; every change is written on the client's Admin activity with
 * who made it. Clients are never shown it (CLIENT_PRICES), so nothing is
 * sent.
 */
const MAX_CENTS = 10_000_00;
function readCents(v, what) {
  if (v == null || v === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > MAX_CENTS) {
    throw new HttpError(400, `${what} must be an amount from $0 to $${(MAX_CENTS / 100).toLocaleString('en-US')}.`);
  }
  return n;
}
const dollars = (c) => (c == null ? 'not priced' : `$${(c / 100).toFixed(c % 100 ? 2 : 0)}`);

export async function setVisitPrice(tenant, user, ref, body) {
  // With checkout on, the stylist prices their own ticket before taking
  // payment (Luis, 2026-12-03); assertMyAppointment has already kept them to
  // visits in their own chair.
  if (!CAN_DELETE.includes(user.role) && !canManageTeam(user) && !ticketCheckoutOn()) {
    throw new HttpError(403, 'Only an owner, an admin or a manager can change a price.');
  }
  await transaction(async (client) => {
    const { rows } = await client.query(
      `SELECT a.id, a.contact_id, a.price_cents, ${visitLinesSql()} AS lines, ${visitNameSql()} AS service_name
         FROM appointments a JOIN services v ON v.id = a.service_id
        WHERE a.ref = $1::text AND a.tenant_id = $2::uuid
        FOR NO KEY UPDATE OF a`,
      [ref, tenant.id],
    );
    const appt = rows[0];
    if (!appt) throw new HttpError(404, 'No appointment with that reference.');
    if (await hasPayments(client)) await assertUnpaid(client, appt.id);
    const saved = Array.isArray(appt.lines) && appt.lines.length ? appt.lines : null;
    const name = (l) => String(l?.name || 'Service');

    let total;
    let before;
    let after;
    if (saved) {
      if (!Array.isArray(body.prices) || body.prices.length !== saved.length) {
        throw new HttpError(400, 'Give a price for each service on the visit.');
      }
      const cents = body.prices.map((v, i) => readCents(v, `The price of ${name(saved[i])}`));
      const typed = cents.filter((c) => c != null);
      if (typed.length && typed.length !== cents.length) {
        throw new HttpError(400, 'Give every service a price, or leave them all empty.');
      }
      total = typed.length ? typed.reduce((a, b) => a + b, 0) : null;
      const lines = saved.map((l, i) => ({ ...l, priceCents: cents[i] }));
      await client.query(
        `UPDATE appointments SET services = $2::jsonb, price_cents = $3::int, ${CHANGED_AT} WHERE id = $1`,
        [appt.id, JSON.stringify(lines), total],
      );
      const say = (ls) => ls.map((l) => `${name(l)} ${dollars(Number.isFinite(l?.priceCents) ? l.priceCents : null)}`).join(', ');
      before = say(saved);
      after = say(lines);
    } else {
      total = readCents(body.total, 'The total');
      await client.query(
        `UPDATE appointments SET price_cents = $2::int, ${CHANGED_AT} WHERE id = $1`,
        [appt.id, total],
      );
      before = `${appt.service_name} ${dollars(appt.price_cents)}`;
      after = `${appt.service_name} ${dollars(total)}`;
    }
    if (appt.contact_id && before !== after) {
      await logChanges(client.query.bind(client), tenant.id, appt.contact_id, user,
        [{ field: 'visit_price', old: before, new: after }]);
    }
  });
  return ticketFor(tenant, ref, null, user);
}

/**
 * The visit's note, edited whole from the pencil on the ticket (Sydaria,
 * 2026-12-15), by anyone who can open that ticket, paid or not.
 *
 * Two kinds of line in it are the app's: "Services: ..." names a visit
 * booked before its services were itemized (visit.js), and "Released: ..."
 * says why a held time was given back (card-hold.js). They are not in the
 * box and stay whatever is typed, so tidying a note never renames a visit;
 * for the same reason a typed line may not start like one.
 */
const APP_LINE = /^(Services|Released): /;
const VISIT_NOTE_MAX = 2000;
function splitNote(notes) {
  const lines = plainText(notes).split('\n');
  return {
    app: lines.filter((l) => APP_LINE.test(l)),
    text: plainText(lines.filter((l) => !APP_LINE.test(l)).join('\n')),
  };
}
export async function setVisitNote(tenant, user, ref, body) {
  const text = readText(body.note, 'The note', VISIT_NOTE_MAX);
  if (text.split('\n').some((l) => APP_LINE.test(l))) {
    throw new HttpError(400, 'A line can\'t start with "Services:" or "Released:". Use Edit services to change the services.');
  }
  const changed = await transaction(async (client) => {
    const { rows } = await client.query(
      'SELECT id, contact_id, notes FROM appointments WHERE ref = $1::text AND tenant_id = $2::uuid FOR NO KEY UPDATE',
      [ref, tenant.id],
    );
    const appt = rows[0];
    if (!appt) throw new HttpError(404, 'No appointment with that reference.');
    const had = splitNote(appt.notes);
    assertNotChanged(had.text, body.was, 'this note');
    if (had.text === text) return null;
    await client.query(
      `UPDATE appointments SET notes = $2::text, ${CHANGED_AT} WHERE id = $1`,
      [appt.id, [...had.app, text].filter(Boolean).join('\n')],
    );
    if (appt.contact_id) {
      await logChanges(client.query.bind(client), tenant.id, appt.contact_id, user,
        [{ field: 'visit_note', old: had.text, new: text }]);
    }
    return appt.id;
  });
  // The note is in the stylist's own Google copy of the visit.
  if (changed) await mirrorToGoogle({ appointmentId: changed }).catch((err) => console.error('google mirror deferred for', ref, err));
  return ticketFor(tenant, ref, null, user);
}

/**
 * Move a booking to a new time, and to another stylist if it was dropped in
 * their column (Appt. Book's drag and drop, 2026-11-02).
 *
 * The desk's rules, as for a desk booking or a team member moving one by
 * text with Karen (karen-sms.js moveIt): any time from now that is free in
 * the stylist's working hours, inside the salon's opening hours, not limited
 * by Google. The time is checked through availableSlots like every other
 * path that books or moves a visit, so a drag cannot land a client outside
 * the hours, over another booking or in somebody's lunch; the no-overlap
 * constraint has the last word if two people move at once.
 *
 * The visit keeps its own length, breaks, services and price. The client
 * gets the usual "your appointment has moved" email (and text, when they
 * agreed to texts), and the stylist's Google copy follows at once.
 */
const MOVABLE_SQL = `SELECT a.*, s.name AS stylist_name, s.slug AS stylist_slug,
              ${visitNameSql()} AS service_name, ${visitLinesSql()} AS lines, v.slug AS service_slug
         FROM appointments a
         JOIN stylists s ON s.id = a.stylist_id
         JOIN services v ON v.id = a.service_id
        WHERE a.ref = $1::text AND a.tenant_id = $2::uuid`;

/** Only a booking still on the books moves; one that happened or was called off stays. */
function assertMovable(current) {
  if (!current) throw new HttpError(404, 'No appointment with that reference.');
  if (current.status !== 'booked') {
    throw new HttpError(409, current.status === 'cancelled'
      ? 'That appointment is cancelled. Reopen it before moving it.'
      : 'That visit has already happened, so it stays where it was.');
  }
}

/**
 * The times this visit could move to on one day, with one stylist (its own
 * unless another is named): its own length and breaks, the desk's rules.
 * The same question moveAppointment asks, so the Move window offers
 * nothing the move would refuse.
 */
async function moveSlots(client, tenant, current, date, slug) {
  try {
    return await availableSlots(client, tenant, {
      serviceSlug: current.service_slug,
      stylistSlug: slug || current.stylist_slug,
      fromDate: date,
      toDate: date,
      excludeAppointmentId: current.id,
      minLeadMin: 0,
      length: { durationMin: current.duration_min, bufferMin: current.buffer_min, breaks: current.breaks },
    });
  } catch (err) {
    // The stylist asked for does not do this service, for instance.
    if (err.status === 404) throw new HttpError(409, err.message);
    throw err;
  }
}

/**
 * For a visit already under way, which availableSlots cannot be asked about
 * (it offers nothing earlier than now): whether making it run to
 * `durationMin` only takes time that is free. The added stretch, from where
 * it ended (or now, if later) to its new end, has to sit inside one of the
 * stylist's shifts that day and miss every block and closure. Other
 * bookings are the no-overlap constraint's, when the row is written.
 */
async function addedTimeIsFree(client, tenant, current, startsAt, durationMin) {
  const mins = (t) => { const [h, m] = String(t).split(':').map(Number); return h * 60 + m; };
  const { rows: shifts } = await client.query(
    'SELECT starts_at, ends_at FROM stylist_hours WHERE stylist_id = $1::uuid AND weekday = $2::int',
    [current.stylist_id, startsAt.weekday % 7],
  );
  const startMin = startsAt.hour * 60 + startsAt.minute;
  const endMin = startMin + durationMin;
  if (!shifts.some((sh) => mins(sh.starts_at) <= startMin && endMin <= mins(sh.ends_at))) return false;
  const oldEnd = startsAt.plus({ minutes: current.duration_min });
  const newEnd = startsAt.plus({ minutes: durationMin });
  const { rows: off } = await client.query(
    `SELECT 1 FROM time_off
      WHERE tenant_id = $1::uuid AND (stylist_id = $2::uuid OR stylist_id IS NULL)
        AND during && tstzrange(least(greatest(now(), $3::timestamptz), $4::timestamptz), $4::timestamptz, '[)')
      LIMIT 1`,
    [tenant.id, current.stylist_id, oldEnd.toISO(), newEnd.toISO()],
  );
  return off.length === 0;
}

/**
 * Change the services on a booked visit from its ticket (2026-11-16, ClickUp
 * 1k58pwrcvmy item 2: "not able to change a service or add a service onto a
 * ticket"; and item 4's "adding it to the ticket later does not close off the
 * time needed").
 *
 * The visit is worked out again exactly as a new booking with these services
 * would be (availableSlots: the stylist's own minutes, color's Start, Break
 * and Finish, every service end to end), with the same stylist at the same
 * start, and has to fit there: their hours, other bookings, blocks and the
 * lunch, by the desk's rules. So a longer visit really holds the extra time
 * on the book, and one that would run into the next client is refused with
 * nothing changed. The no-overlap constraint has the last word.
 *
 * A visit already under way (checked in, its start passed) cannot be asked
 * of availableSlots, which offers nothing earlier than now. Then only what
 * is added after now has to be free: the visit's span from now on must miss
 * blocks and closures and finish inside the stylist's shift, and the
 * constraint guards the other bookings.
 *
 * Prices: a service that stays keeps the price on the ticket (typed by the
 * desk, or as booked); a new one takes its stylist's price; the visit is
 * priced only when every service is, as at booking. Nothing is sent to the
 * client, as with a price change; the stylist's Google copy follows.
 */
const MAX_VISIT_SERVICES = 6;   // availableSlots takes the first and five more

export async function setVisitServices(tenant, user, ref, body) {
  const slugs = Array.isArray(body.services)
    ? [...new Set(body.services.map((x) => String(x || '').trim()).filter(Boolean))] : [];
  if (!slugs.length) {
    throw new HttpError(400, 'Keep at least one service on the visit. To call it off, cancel the appointment.');
  }
  if (slugs.length > MAX_VISIT_SERVICES) {
    throw new HttpError(400, `A visit can have up to ${MAX_VISIT_SERVICES} services.`);
  }

  const result = await transaction(async (client) => {
    const current = (await client.query(`${MOVABLE_SQL} FOR NO KEY UPDATE OF a`, [ref, tenant.id])).rows[0];
    if (!current) throw new HttpError(404, 'No appointment with that reference.');
    if (current.status !== 'booked') {
      throw new HttpError(409, current.status === 'cancelled'
        ? 'That appointment is cancelled. Reopen it before changing its services.'
        : 'That visit is closed, so its services stay as they were.');
    }
    if (await hasPayments(client)) await assertUnpaid(client, current.id);
    const saved = Array.isArray(current.lines) && current.lines.length ? current.lines : null;
    const before = (saved || [{ slug: current.service_slug, name: current.service_name }]);
    if (before.map((l) => l.slug).join(',') === slugs.join(',')) return { changed: false };

    const startsAt = DateTime.fromJSDate(new Date(current.starts_at)).setZone(tenant.timezone);
    const started = startsAt <= DateTime.now();
    let found;
    try {
      found = await availableSlots(client, tenant, {
        serviceSlug: slugs[0],
        extraServiceSlugs: slugs.slice(1),
        stylistSlug: current.stylist_slug,
        // Under way: today only gives the visit's length; the fit is below.
        fromDate: started ? DateTime.now().setZone(tenant.timezone).toISODate() : startsAt.toISODate(),
        toDate: started ? DateTime.now().setZone(tenant.timezone).toISODate() : startsAt.toISODate(),
        excludeAppointmentId: current.id,
        minLeadMin: 0,
      });
    } catch (err) {
      // A service that is off, or one this stylist does not do.
      if (err.status === 404) {
        throw new HttpError(409, err.message === 'That stylist does not offer this service.'
          || err.message === 'That stylist does not offer all of these services.'
          ? `${current.stylist_name} does not do ${slugs.length > 1 ? 'all of these services' : 'that service'}.`
          : err.message);
      }
      throw err;
    }
    const visit = found.visits.get(current.stylist_id);
    if (!visit) throw new HttpError(409, `${current.stylist_name} does not do all of these services.`);
    const endsAt = startsAt.plus({ minutes: visit.durationMin });
    const tooLong = `${current.stylist_name} is not free for that. With these services the visit would run to ${endsAt.toFormat('h:mm a')}, into another booking, a block or past their hours.`;

    if (!started) {
      const fits = found.days.flatMap((d) => d.slots)
        .some((x) => DateTime.fromISO(x.start).toMillis() === startsAt.toMillis() && x.stylistIds.includes(current.stylist_id));
      if (!fits) throw new HttpError(409, tooLong);
    } else if (visit.durationMin > current.duration_min
      && !(await addedTimeIsFree(client, tenant, current, startsAt, visit.durationMin))) {
      throw new HttpError(409, tooLong);
    }

    // What the ticket already says a staying service costs wins over the
    // stylist's figure: the desk may have typed it.
    const kept = new Map((saved || []).map((l) => [l.slug, l.priceCents ?? null]));
    const lines = visit.lines.map((l) => (kept.has(l.slug) ? { ...l, priceCents: kept.get(l.slug) } : l));
    const priced = lines.every((l) => Number.isFinite(l.priceCents));
    const total = priced ? lines.reduce((t, l) => t + l.priceCents, 0) : null;
    const ids = new Map([found.service, ...found.extras].map((v) => [v.slug, v.id]));

    try {
      await client.query(
        `UPDATE appointments
            SET service_id = $2::uuid, duration_min = $3::int, buffer_min = $4::int,
                price_cents = $5::int, breaks = $6::jsonb,
                during = tstzrange(starts_at, starts_at + make_interval(mins => $3::int + $4::int), '[)'),
                updated_at = now()
          WHERE id = $1::uuid AND status = 'booked'`,
        [current.id, ids.get(lines[0].slug), visit.durationMin, visit.bufferMin || 0, total,
          JSON.stringify(visit.breaks || [])],
      );
    } catch (err) {
      if (err.code === EXCLUSION_VIOLATION) throw new HttpError(409, tooLong);
      throw err;
    }
    if (await hasColumn('appointments', 'services', client)) {
      await client.query('UPDATE appointments SET services = $2::jsonb WHERE id = $1::uuid',
        [current.id, JSON.stringify(lines)]);
    }
    if (current.contact_id) {
      const say = (ls) => ls.map((l) => l.name).join(' + ');
      await logChanges(client.query.bind(client), tenant.id, current.contact_id, user,
        [{ field: 'visit_services', old: say(before), new: say(lines) }]);
    }
    return { changed: true, id: current.id };
  });

  if (result.changed) {
    await mirrorToGoogle({ appointmentId: result.id }).catch((err) => console.error('google mirror deferred for', ref, err));
  }
  return ticketFor(tenant, ref, null, user);
}

/** GET ?ref=&times=YYYY-MM-DD[&stylist=]: where the Move window can put it. */
export async function moveTimes(tenant, ref, date, slug) {
  return transaction(async (client) => {
    const current = (await client.query(MOVABLE_SQL, [ref, tenant.id])).rows[0];
    assertMovable(current);
    const { days } = await moveSlots(client, tenant, current, date, slug);
    return days.flatMap((d) => d.slots).map((x) => x.start);
  });
}

export async function moveAppointment(tenant, user, ref, { start, stylist, notify = true }) {
  const requested = DateTime.fromISO(requireString(start, 'New time', { max: 40 }), { setZone: true });
  if (!requested.isValid) throw new HttpError(400, 'That time is not valid.');
  const startsAt = requested.setZone(tenant.timezone);
  const toSlug = stylist ? requireString(stylist, 'Stylist', { max: 80 }) : null;

  const { appt, previousStart, moved } = await transaction(async (client) => {
    const current = (await client.query(`${MOVABLE_SQL} FOR NO KEY UPDATE OF a`, [ref, tenant.id])).rows[0];
    // A booking whose time has passed can still be moved on, to now or
    // later (the salon asked, 2026-11-02, that staff can always move a
    // booked visit): availableSlots offers nothing earlier than now.
    assertMovable(current);
    const targetSlug = toSlug || current.stylist_slug;
    const same = targetSlug === current.stylist_slug
      && startsAt.toMillis() === DateTime.fromJSDate(new Date(current.starts_at)).toMillis();
    if (same) return { appt: current, previousStart: current.starts_at, moved: false };

    const found = await moveSlots(client, tenant, current, startsAt.toISODate(), targetSlug);
    const slot = found.days.flatMap((d) => d.slots)
      .find((x) => DateTime.fromISO(x.start).toMillis() === startsAt.toMillis());
    if (!slot) {
      throw new HttpError(409, `${startsAt.toFormat('h:mm a')} is not free for this visit. It may run past their hours or into another booking.`);
    }
    const stylistId = slot.stylistIds[0];
    const to = found.stylists.find((x) => x.id === stylistId);
    try {
      const { rows: up } = await client.query(
        `UPDATE appointments
            SET starts_at = $2::timestamptz, stylist_id = $3::uuid,
                during = tstzrange($2::timestamptz,
                                   $2::timestamptz + make_interval(mins => duration_min + buffer_min), '[)'),
                updated_at = now()
          WHERE id = $1::uuid AND status = 'booked'
          RETURNING *`,
        [current.id, startsAt.toISO(), stylistId],
      );
      return {
        appt: {
          ...up[0],
          stylist_name: to?.name ?? current.stylist_name,
          stylist_slug: to?.slug ?? current.stylist_slug,
          service_name: current.service_name,
          service_slug: current.service_slug,
          lines: current.lines,
        },
        previousStart: current.starts_at,
        moved: true,
      };
    } catch (err) {
      if (err.code === EXCLUSION_VIOLATION) {
        throw new HttpError(409, 'That time has just been taken. Pick another.');
      }
      throw err;
    }
  });

  if (moved) {
    // The client hears about it only when the person moving it chose
    // "Send the Client a Notification" (asked for 2026-11-02);
    // "Just Move the Appointment" changes the schedule quietly. The stylist's
    // Google copy follows either way: that is their diary, not a message.
    if (notify) {
      try {
        await sendReschedule(appt, previousStart, tenant);
      } catch (err) {
        console.error('reschedule email failed for', ref, err);
      }
    }
    await mirrorToGoogle({ appointmentId: appt.id }).catch((err) => console.error('google mirror deferred for', ref, err));
  }
  return { appt, moved };
}

/**
 * Drag an appointment's top or bottom edge on Appt. Book (Luis, 2026-11-20,
 * ClickUp 1k58pwrdfee: stylists "want the ability to manually edit their
 * appt calendar by dragging the edges"). `start` and `end` are the visit's
 * new start and the end of the client's time; the clean-down still follows.
 *
 * It has to fit as a move does: the same stylist, the same day, inside
 * their hours and clear of their other bookings, blocks and lunch, by the
 * desk's rules (moveSlots, with the new length). A visit already under way
 * keeps its start (it has happened) and only the time it gains is checked
 * (addedTimeIsFree); shortening needs nothing. The no-overlap constraint
 * has the last word. Anything that does not fit is refused and the visit
 * keeps its times.
 *
 * A color's processing break stays where it is in the day: moving the top
 * edge shifts its offset, and neither edge may reach into it (there must be
 * work before and after it, or the Start or Finish would vanish).
 *
 * A one-service visit's line takes the new length, so the ticket adds up;
 * the lines of several services keep their own minutes. The client hears
 * about it only when the start moved and "Send the Client a Notification"
 * was chosen, as with a move; the stylist's Google copy always follows.
 */
const RESIZE_MIN = 5;           // as a service's own minutes: 5 to 720
const RESIZE_MAX = 720;
const BREAK_EDGE_MIN = 5;       // work kept either side of a processing break

export async function resizeAppointment(tenant, user, ref, { start, end, notify = true }) {
  const read = (v, what) => {
    const t = DateTime.fromISO(requireString(v, what, { max: 40 }), { setZone: true });
    if (!t.isValid) throw new HttpError(400, `That ${what.toLowerCase()} is not valid.`);
    return t.setZone(tenant.timezone).startOf('minute');
  };
  const startsAt = read(start, 'Start');
  const endsAt = read(end, 'End');
  const durationMin = Math.round(endsAt.diff(startsAt, 'minutes').minutes);
  if (durationMin <= 0) throw new HttpError(400, 'The end has to be after the start.');
  if (durationMin < RESIZE_MIN || durationMin > RESIZE_MAX) {
    throw new HttpError(400, `An appointment runs from ${RESIZE_MIN} minutes to ${RESIZE_MAX / 60} hours.`);
  }

  const { appt, previousStart, changed, startChanged } = await transaction(async (client) => {
    const current = (await client.query(`${MOVABLE_SQL} FOR NO KEY UPDATE OF a`, [ref, tenant.id])).rows[0];
    if (!current) throw new HttpError(404, 'No appointment with that reference.');
    if (current.status !== 'booked') {
      throw new HttpError(409, current.status === 'cancelled'
        ? 'That appointment is cancelled. Reopen it before changing its times.'
        : 'That visit has already happened, so its times stay as they were.');
    }
    const was = DateTime.fromJSDate(new Date(current.starts_at)).setZone(tenant.timezone);
    if (startsAt.toISODate() !== was.toISODate() || endsAt.toISODate() !== was.toISODate()) {
      throw new HttpError(400, 'Dragging an edge keeps the appointment on its day. To change the day, move it.');
    }
    const moved = startsAt.toMillis() !== was.toMillis();
    if (!moved && durationMin === current.duration_min) {
      return { appt: current, previousStart: current.starts_at, changed: false, startChanged: false };
    }

    // The processing break stays put in the day; its offset follows the start.
    const shift = Math.round(was.diff(startsAt, 'minutes').minutes);
    const breaks = (Array.isArray(current.breaks) ? current.breaks : []).map(([at, len]) => [at + shift, len]);
    if (breaks.some(([at, len]) => at < BREAK_EDGE_MIN || at + len > durationMin - BREAK_EDGE_MIN)) {
      throw new HttpError(409, 'The color’s processing time has to stay inside the visit, with time to work before and after it.');
    }

    const tooLong = `${current.stylist_name} is not free from ${startsAt.toFormat('h:mm a')} to ${endsAt.toFormat('h:mm a')}. It would run into another booking, a block or outside their hours.`;
    const started = was <= DateTime.now();
    if (started) {
      if (moved) throw new HttpError(409, 'This visit has already started, so only its end can change.');
      if (durationMin > current.duration_min
        && !(await addedTimeIsFree(client, tenant, current, was, durationMin))) {
        throw new HttpError(409, tooLong);
      }
    } else {
      let found;
      try {
        found = await availableSlots(client, tenant, {
          serviceSlug: current.service_slug,
          stylistSlug: current.stylist_slug,
          fromDate: startsAt.toISODate(),
          toDate: startsAt.toISODate(),
          excludeAppointmentId: current.id,
          minLeadMin: 0,
          length: { durationMin, bufferMin: current.buffer_min, breaks },
        });
      } catch (err) {
        if (err.status === 404) throw new HttpError(409, err.message);
        throw err;
      }
      const fits = found.days.flatMap((d) => d.slots)
        .some((x) => DateTime.fromISO(x.start).toMillis() === startsAt.toMillis() && x.stylistIds.includes(current.stylist_id));
      if (!fits) {
        throw new HttpError(409, startsAt <= DateTime.now() ? `${startsAt.toFormat('h:mm a')} has passed.` : tooLong);
      }
    }

    let up;
    try {
      ({ rows: up } = await client.query(
        `UPDATE appointments
            SET starts_at = $2::timestamptz, duration_min = $3::int, breaks = $4::jsonb,
                during = tstzrange($2::timestamptz,
                                   $2::timestamptz + make_interval(mins => $3::int + buffer_min), '[)'),
                updated_at = now()
          WHERE id = $1::uuid AND status = 'booked'
          RETURNING *`,
        [current.id, startsAt.toISO(), durationMin, JSON.stringify(breaks)],
      ));
    } catch (err) {
      if (err.code === EXCLUSION_VIOLATION) throw new HttpError(409, tooLong);
      throw err;
    }
    // One service: its line is the visit, so it takes the new length.
    const lines = Array.isArray(current.lines) ? current.lines : null;
    if (lines && lines.length === 1 && await hasColumn('appointments', 'services', client)) {
      await client.query('UPDATE appointments SET services = $2::jsonb WHERE id = $1::uuid',
        [current.id, JSON.stringify([{ ...lines[0], durationMin }])]);
    }
    return {
      appt: { ...up[0], stylist_name: current.stylist_name, stylist_slug: current.stylist_slug,
        service_name: current.service_name, service_slug: current.service_slug, lines: current.lines },
      previousStart: current.starts_at,
      changed: true,
      startChanged: moved,
    };
  });

  let notified = false;
  if (changed) {
    if (startChanged && notify) {
      try {
        await sendReschedule(appt, previousStart, tenant);
        notified = true;
      } catch (err) {
        console.error('reschedule email failed for', ref, err);
      }
    }
    await mirrorToGoogle({ appointmentId: appt.id }).catch((err) => console.error('google mirror deferred for', ref, err));
  }
  return { appt, changed, startChanged, notified };
}

/**
 * Anyone but the owner reaches only appointments in their own chair (asked
 * for 2026-11-03, scope.js), and moves them only within it. Anything else
 * reads as not found, which is all it is to them.
 */
export async function assertMyAppointment(user, tenant, ref, { toStylist = null } = {}) {
  const chair = await chairOf(user);
  if (!chair) return;
  const { rows } = await query(
    'SELECT stylist_id FROM appointments WHERE tenant_id = $1::uuid AND ref = $2::text',
    [tenant.id, ref],
  );
  if (!rows[0] || !inChair(chair, rows[0].stylist_id)) throw new HttpError(404, 'No appointment with that reference.');
  if (toStylist && !chair.slugs.includes(toStylist)) throw new HttpError(403, 'You can only move it within your own chair.');
}

/**
 * The card for a visit held waiting for one (card on file), from the ticket.
 * The caller has already checked the visit is in this person's chair
 * (assertMyAppointment). A link holds the time again for as long as a desk
 * booking's, since the client is only now being sent it; a card read back
 * with the client confirms the visit and sends the one confirmation.
 */
// One card link per visit per this many minutes, from the ticket.
const LINK_COOLDOWN_MIN = 10;

export async function cardAction(tenant, user, ref, action, body, origin) {
  const { rows: [a] } = await query(
    'SELECT id FROM appointments WHERE tenant_id = $1::uuid AND ref = $2::text', [tenant.id, ref],
  );
  if (!a) throw new HttpError(404, 'No appointment with that reference.');
  // Card charges switched off since the visit was held: a card attached now
  // could never be charged, and a link would only lead to a page that
  // cannot take one.
  if (!cardFeesOn()) {
    throw new HttpError(409, "Card charges are off, so this visit's card can't be taken until they're back on.", 'CHARGES_OFF');
  }
  if (action === 'card-saved') {
    if (body.cardConfirmed !== true) {
      throw new HttpError(400, 'Confirm the card and the no-show fee with the client first.', 'CARD_NOT_CONFIRMED');
    }
    await useSavedCard(pool(), tenant, a.id, { source: 'saved_desk', confirmedBy: user.id, policyVersion: body.policyVersion, policyFee: body.policyFee });
    return { ref, action, status: 'booked', cardSaved: true };
  }
  // Held again for as long as a desk booking's, but never past the start
  // (a hold after it would keep a visit that has begun "awaiting card"), and
  // a link at most once every ten minutes: each press re-holds the time and
  // sends the client another message.
  const { rows: [held] } = await query(
    `UPDATE appointments
        SET hold_until = GREATEST(hold_until, LEAST(now() + make_interval(mins => $2::int), starts_at)),
            card_link_sent_at = now(), updated_at = now()
      WHERE id = $1::uuid AND status = 'booked' AND hold_until IS NOT NULL AND hold_until > now()
        AND card_pm_id IS NULL AND starts_at > now()
        AND (card_link_sent_at IS NULL OR card_link_sent_at <= now() - make_interval(mins => $3::int))
      RETURNING hold_until`,
    [a.id, HOLD_MIN.staff, LINK_COOLDOWN_MIN],
  );
  if (!held) {
    const { rows: [now] } = await query(
      `SELECT status = 'booked' AND hold_until IS NOT NULL AND hold_until > now() AND card_pm_id IS NULL AS held,
              starts_at <= now() AS started,
              card_link_sent_at > now() - make_interval(mins => $2::int) AS recent
         FROM appointments WHERE id = $1::uuid`,
      [a.id, LINK_COOLDOWN_MIN],
    );
    if (now?.held && now.started) throw new HttpError(409, 'This visit has already started, so a card link would come too late.', 'VISIT_STARTED');
    if (now?.held && now.recent) {
      throw new HttpError(409, `A card link was sent in the last ${LINK_COOLDOWN_MIN} minutes. Give the client a moment, then try again.`, 'LINK_RECENT');
    }
    throw new HttpError(409, 'This visit is no longer waiting for a card.', 'HOLD_RELEASED');
  }
  const cardLink = await sendCardLink({ query }, tenant, a.id, { origin });
  return { ref, action, holdUntil: held.hold_until, cardLink };
}

export default handler({
  async GET(req, res) {
    const user = await requireStaff(req);
    const tenant = await tenantForUser(user);
    const url = new URL(req.url, 'http://localhost');
    const ref = requireString(url.searchParams.get('ref'), 'Reference', { max: 16 }).toUpperCase();
    await assertMyAppointment(user, tenant, ref, { toStylist: url.searchParams.get('stylist') || null });
    if (url.searchParams.has('times')) {
      const date = requireDate(url.searchParams.get('times'), 'Date');
      const slug = url.searchParams.get('stylist') || null;
      return json(res, 200, { ref, date, times: await moveTimes(tenant, ref, date, slug) });
    }
    const ticket = await ticketFor(tenant, ref, null, user);
    if (!ticket) throw new HttpError(404, 'No appointment with that reference.');
    return json(res, 200, ticket);
  },

  async POST(req, res) {
    assertSameOrigin(req);
    const user = await requireStaff(req);
    const tenant = await tenantForUser(user);
    const body = await readJson(req);

    const ref = requireString(body.ref, 'Reference', { max: 16 }).toUpperCase();
    const action = requireString(body.action, 'Action', { max: 20 });
    await assertMyAppointment(user, tenant, ref, { toStylist: action === 'move' ? body.stylist || null : null });
    if (action === 'price') return json(res, 200, await setVisitPrice(tenant, user, ref, body));
    if (action === 'services') return json(res, 200, await setVisitServices(tenant, user, ref, body));
    if (action === 'note') return json(res, 200, await setVisitNote(tenant, user, ref, body));
    if (action === 'card-link' || action === 'card-saved') {
      return json(res, 200, await cardAction(tenant, user, ref, action, body, publicOrigin(req, tenant)));
    }
    if (action === 'resize') {
      const { appt, changed, startChanged, notified } = await resizeAppointment(tenant, user, ref, {
        start: body.start, end: body.end, notify: body.notify !== false,
      });
      return json(res, 200, {
        ref, action, changed, startChanged, notified,
        startsAt: appt.starts_at, durationMin: appt.duration_min,
      });
    }
    if (action === 'move') {
      // Notifying is the default; only an explicit false keeps it quiet.
      const notify = body.notify !== false;
      const { appt, moved } = await moveAppointment(tenant, user, ref, { start: body.start, stylist: body.stylist, notify });
      return json(res, 200, {
        ref, action, moved, notified: moved && notify, startsAt: appt.starts_at, stylistSlug: appt.stylist_slug, stylist: appt.stylist_name,
      });
    }
    const result = await applyAppointmentAction(tenant, user, ref, action);

    if (result.deleted) {
      return json(res, 200, { ref, action, deleted: true });
    }

    return json(res, 200, {
      ref,
      action,
      status: result.appt.status,
      checkedInAt: result.appt.checked_in_at,
    });
  },
});

/**
 * What each status change sets in motion, and what it calls off.
 *
 * Kept here rather than inside the transaction because none of it is worth
 * failing the status change for: an email that is not queued is a missed
 * follow-up, an aborted transaction is a diary that disagrees with itself.
 */
async function followUps(action, appt, tenant) {
  const who = {
    tenantId: tenant.id,
    appointmentId: appt.id,
    contactId: appt.contact_id || null,
    toName: appt.guest_name,
    toEmail: appt.guest_email,
  };
  if (!appt.guest_email) return;

  if (action === 'no_show') {
    // M5. An hour, then three days: long enough not to read as automated,
    // soon enough that the visit is still in mind.
    await enqueue('no_show_1', { ...who, sendAfter: at({ hours: 1 }) });
    await enqueue('no_show_2', { ...who, sendAfter: at({ days: 3 }) });
    return;
  }

  if (action === 'complete') {
    // M7 and M8. The review ask goes last, so a guest who was unhappy has
    // already had somewhere to say so.
    await enqueue('post_visit', { ...who, sendAfter: at({ hours: 3 }) });
    await enqueue('aftercare', { ...who, sendAfter: at({ days: 1 }) });
    await enqueue('review_ask', { ...who, sendAfter: at({ days: 2 }) });
    return;
  }

  if (action === 'cancel') {
    // M6, but only when it is late enough to matter. Earlier than that the
    // ordinary cancellation email has already said everything.
    const hoursAhead = (new Date(appt.starts_at) - Date.now()) / 3600000;
    if (hoursAhead < 24) {
      await enqueue('late_cancel', { ...who, sendAfter: at({ hours: 1 }) });
    }
    // Nothing else queued about this booking still makes sense.
    await cancelFor({ appointmentId: appt.id }, 'appointment cancelled',
      ['welcome_new', 'post_visit', 'aftercare', 'review_ask']);
    return;
  }

  if (action === 'reopen') {
    await cancelFor({ appointmentId: appt.id }, 'appointment reopened', ['late_cancel']);
  }
}
