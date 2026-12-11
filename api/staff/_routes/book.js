/**
 * POST /api/staff/book — the front desk booking somebody in.
 *
 * Goes through the same createBooking as the public page. One path, so the
 * two cannot drift and the exclusion constraint protects both equally.
 *
 * Two things differ from a guest booking. An email address is optional,
 * because somebody standing at the desk may only leave a phone number. And
 * the minimum lead time is dropped: a guest should not book online for ten
 * minutes' time, but a member of staff looking at the person in front of them
 * absolutely can.
 *
 * With a stylist the no-show policy covers, the desk says how the client's
 * card comes in (`card`), and without it nothing is booked:
 *   'saved'  the client's card on file, read back with them (`cardConfirmed:
 *            true`): attached and confirmed at once, in the same transaction
 *            as the booking.
 *   'link'   held for HOLD_MIN.staff and the card link sent to the client
 *            (sendCardLink, card-codes.js); it confirms when they save one.
 */
import { assertSameOrigin, requireStaff } from '../../_lib/auth.js';
import { assertClientInChair, bookableSlug, chairOf } from '../../_lib/scope.js';
import { createBooking } from '../../_lib/booking.js';
import { attachSavedCard, sendCardLink } from '../../_lib/card-codes.js';
import { HOLD_MIN, publicOrigin } from '../../_lib/card-hold.js';
import { query, transaction } from '../../_lib/db.js';
import { sendConfirmation } from '../../_lib/email.js';
import { emailProblem } from '../../_lib/email-check.js';
import { mirrorToGoogle } from '../../_lib/google-mirror.js';
import { at, enqueue } from '../../_lib/scheduled.js';
import {
  HttpError, handler, json, optionalPhone, readJson, requireId, requireString,
} from '../../_lib/http.js';
import { tenantForUser } from '../../_lib/tenant.js';
import { typedTiming } from './availability.js';

export default handler({
  async POST(req, res) {
    assertSameOrigin(req);
    const user = await requireStaff(req);
    const tenant = await tenantForUser(user);
    const body = await readJson(req);

    const contactId = typeof body.contact === 'string' && body.contact ? body.contact : null;
    const card = body.card == null || body.card === '' ? null : String(body.card);
    if (card && !CARD_WAYS.includes(card)) throw new HttpError(400, 'Choose the card on file or send the client a card link.', 'BAD_CARD');
    // Staff read the last 4 digits back with the client; the server cannot
    // check that, so it is at least never assumed.
    if (card === 'saved' && body.cardConfirmed !== true) {
      throw new HttpError(400, 'Confirm the card and the no-show fee with the client first.', 'CARD_NOT_CONFIRMED');
    }
    // A saved card belongs to a client already in this person's book (checked
    // below), never to whoever a typed phone or email happens to match.
    if (card === 'saved' && !contactId) {
      throw new HttpError(400, 'Choose the client from Clients to use their card on file.', 'CARD_NEEDS_CLIENT');
    }
    // Into their own chair only, for anyone but the owner, and for a client
    // already in their book (scope.js); a new client is made as before.
    const stylistSlug = await bookableSlug(user, body.stylist && body.stylist !== 'any'
      ? requireId(body.stylist, 'Stylist')
      : null);
    if (contactId) await assertClientInChair(user, contactId, await chairOf(user));

    const appointment = await transaction(async (client) => {
      let guestName = typeof body.name === 'string' ? body.name.trim() : '';
      let guestEmail = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      let guestPhone = optionalPhone(body.phone);
      // Still optional at the desk, but one typed in must be able to receive
      // mail (2026-11-12): there was no check here at all, so "gmail.conm"
      // was booked and its confirmation "sent" into nothing.
      const emailIssue = guestEmail ? emailProblem(guestEmail) : null;
      if (emailIssue) throw new HttpError(400, emailIssue, 'BAD_EMAIL');

      // Booking from a contact card: take their details rather than making
      // the front desk retype them, and mistype them.
      if (contactId) {
        const { rows } = await client.query(
          'SELECT name, email, phone FROM contacts WHERE id = $1 AND tenant_id = $2',
          [contactId, tenant.id],
        );
        if (!rows[0]) throw new HttpError(404, 'That contact no longer exists.');
        guestName = guestName || rows[0].name;
        guestEmail = guestEmail || rows[0].email;
        guestPhone = guestPhone || rows[0].phone;
      }

      if (!guestName) throw new HttpError(400, 'Who is the appointment for?');
      if (!guestEmail && !guestPhone) {
        throw new HttpError(400, 'An email address or a phone number is needed.');
      }

      const booked = await createBooking(client, tenant, {
        serviceSlug: requireId(body.service, 'Service'),
        // The visit's other services, for one stylist end to end (Karen's
        // "anything else in the same visit?"); none, as before, when absent.
        extraServiceSlugs: (Array.isArray(body.with) ? body.with : String(body.with || '').split(','))
          .map((x) => String(x).trim()).filter(Boolean).slice(0, 5)
          .map((x) => requireId(x, 'Service')),
        stylistSlug,
        start: requireString(body.start, 'Appointment time', { max: 40 }),
        guestName,
        guestEmail,
        guestPhone,
        notes: typeof body.notes === 'string' ? body.notes.trim().slice(0, 1000) : '',
        channel: 'staff',
        // Karen in the app books on the signed-in person's behalf; the
        // history says it was her (036). Anything else is the person.
        via: body.via === 'karen' ? 'karen' : null,
        bookedBy: user.id,
        contactId,
        minLeadMin: 0,
        holdMin: HOLD_MIN.staff,
        // Initial, Process and Complete typed in Book Appointment, if any.
        timing: typedTiming(body.timing || {}),
      });

      // Held: the stylist booked is one the policy covers. Refusing here
      // rolls the booking back with the rest of the transaction.
      if (booked.hold_until) {
        if (!card) throw new HttpError(400, 'This stylist needs a card on file.', 'CARD_NEEDED');
        if (card === 'saved') {
          await attachSavedCard(client, tenant, booked.id, {
            source: 'saved_desk', confirmedBy: user.id, policyVersion: body.policyVersion, policyFee: body.policyFee,
          });
          return { ...booked, hold_until: null, cardSaved: true };
        }
      }
      return booked;
    });

    // Waiting for the client's card: no confirmation and no welcome until it
    // is saved (the card's own confirmation goes then), only the link.
    if (appointment.hold_until) {
      const cardLink = await sendCardLink({ query }, tenant, appointment.id, { origin: publicOrigin(req, tenant) });
      await mirrorToGoogle().catch((err) => console.error('google mirror deferred for', appointment.ref, err));
      return json(res, 201, {
        ...summary(appointment),
        cardRequired: true,
        holdUntil: appointment.hold_until,
        cardLink,
      });
    }

    // A phone-only booking is normal at a front desk: sendConfirmation then
    // only texts, and only a client who agreed to texts (sms-notify.js).
    try {
      await sendConfirmation(appointment, tenant);
    } catch (err) {
      console.error('confirmation email failed for', appointment.ref, err);
    }

    await queueWelcome(appointment, tenant);

    // Onto the stylist's Google Calendar now rather than at the daily cron,
    // which puts right anything that fails here.
    await mirrorToGoogle().catch((err) => console.error('google mirror deferred for', appointment.ref, err));

    return json(res, 201, { ...summary(appointment), ...(appointment.cardSaved ? { cardSaved: true } : {}) });
  },
});

const CARD_WAYS = ['saved', 'link'];

function summary(appointment) {
  return {
    ref: appointment.ref,
    startsAt: appointment.starts_at,
    service: appointment.service_name,
    stylist: appointment.stylist_name,
    durationMin: appointment.duration_min,
    guestName: appointment.guest_name,
  };
}

/**
 * Queue the new guest welcome, if this really is their first booking.
 *
 * Asked of the database rather than the request: the contact row is the only
 * thing that knows whether this person has been here before, and two bookings
 * for the same new guest (one online, one at the desk) must not both count as
 * the first. The unique index on the queue would catch the duplicate anyway;
 * this keeps the second one from ever being written.
 */
async function queueWelcome(appointment, tenant) {
  if (!appointment.guest_email || !appointment.contact_id) return;
  try {
    const { rows } = await query(
      `SELECT count(*)::int AS n FROM appointments
        WHERE contact_id = $1 AND id <> $2 AND status <> 'cancelled'`,
      [appointment.contact_id, appointment.id],
    );
    if (rows[0].n > 0) return;
    await enqueue('welcome_new', {
      tenantId: tenant.id,
      appointmentId: appointment.id,
      contactId: appointment.contact_id,
      toName: appointment.guest_name,
      toEmail: appointment.guest_email,
      // Far enough behind the confirmation that the two do not land together
      // and read as one message sent twice.
      sendAfter: at({ hours: 1 }),
    });
  } catch (err) {
    console.warn('welcome not queued for', appointment.ref, err.message);
  }
}
