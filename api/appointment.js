/**
 * /api/appointment?ref=…&t=… — what a guest can do with their own booking.
 *
 *   GET     look it up
 *   POST    the card step, and a payment to approve: { action }
 *           'card'         Stripe's page for a new card
 *           'card-inline'  the same, as a form inside the website's popup
 *           'card-offer'   the same form, optional, on a visit booked with no policy
 *           'card-code'    a code to the client on record, to reuse their card
 *           'card-verify'  check that code ({ code })
 *           'card-use'     attach the saved card, after a code or with { c }
 *           'approve-pay'  pay at Checkout with the saved card, the client's own tap ({ approve })
 *           'approve-check' what Stripe says after the client's bank check
 *   PATCH   reschedule
 *   DELETE  cancel (inside the policy's window, only with &late=ok)
 *
 * There are no accounts. The token from the confirmation email is the
 * credential, which is the right trade for a salon: an account nobody wants
 * to create is a booking nobody completes. The token is random, single
 * purpose, and useless once the appointment is cancelled.
 */
import { DateTime } from 'luxon';

import { availableSlots } from './_lib/availability.js';
import { readCardLink, reusableCard, sendCardCode, useSavedCard, verifyCardCode } from './_lib/card-codes.js';
import { canOfferCard, startCardOffer } from './_lib/card-offer.js';
import {
  confirmCheckoutSession, consentFor, extendHoldOnce, isHeld, lateCancelFeeCents, publicOrigin,
  releaseHold, startCardCheckout,
} from './_lib/card-hold.js';
import { CLIENT_PRICES } from './_lib/config.js';
import { EXCLUSION_VIOLATION, pool, transaction } from './_lib/db.js';
import { flagFee } from './_lib/fees.js';
import { approveCheck, approvePay, payLinkView } from './_lib/pay-link.js';
import { cardFeesOn, publishableKey } from './_lib/stripe.js';
import { sendCancellation, sendReschedule } from './_lib/email.js';
import { mirrorToGoogle } from './_lib/google-mirror.js';
import {
  HttpError, handler, json, readJson, requireDate, requireId, requireString, tokenMatches,
} from './_lib/http.js';
import { tenantForRequest } from './_lib/tenant.js';
import { visitLinesSql, visitNameSql } from './_lib/visit.js';

/**
 * The stylist's Google copy follows at once rather than at the daily cron.
 * The change is already committed, so a failure here is only a delay.
 */
async function nudgeQueue(ref) {
  await mirrorToGoogle().catch((err) => console.error('google mirror deferred for', ref, err));
}

const SLOT_TAKEN = 'SLOT_TAKEN';

/**
 * Find the appointment and prove the caller owns it.
 *
 * The lookup is by reference alone and the token compared afterwards in
 * constant time, so a wrong token and an unknown reference are
 * indistinguishable from outside: there is no way to discover which
 * references exist.
 */
async function load(client, req, tenant, { forUpdate = false } = {}) {
  const url = new URL(req.url, 'http://localhost');
  const ref = requireString(url.searchParams.get('ref'), 'Reference', { max: 16 }).toUpperCase();
  const token = requireString(url.searchParams.get('t'), 'Token', { max: 64 });

  const { rows } = await client.query(
    `SELECT a.*, s.name AS stylist_name, s.slug AS stylist_slug,
            ${visitNameSql()} AS service_name, ${visitLinesSql()} AS lines, v.slug AS service_slug
       FROM appointments a
       JOIN stylists s ON s.id = a.stylist_id
       JOIN services v ON v.id = a.service_id
      WHERE a.ref = $1 AND a.tenant_id = $2
      ${forUpdate ? 'FOR NO KEY UPDATE OF a' : ''}`,
    [ref, tenant.id],
  );

  const appt = rows[0];
  if (!appt || !tokenMatches(token, appt.manage_token)) {
    throw new HttpError(404, 'We could not find that appointment.');
  }
  return appt;
}

function present(appt) {
  return {
    ref: appt.ref,
    status: appt.status,
    // Every service of the visit (visit.js), not only the first.
    service: appt.service_name,
    serviceSlug: appt.service_slug,
    stylist: appt.stylist_name,
    stylistSlug: appt.stylist_slug,
    startsAt: appt.starts_at,
    durationMin: appt.duration_min,
    // The guest's own page: no price until the salon shows clients its
    // prices (CLIENT_PRICES).
    price: !CLIENT_PRICES || appt.price_cents == null ? null : appt.price_cents / 100,
    guestName: appt.guest_name,
    // Not the visit's note: the team writes there (the ticket's pencil,
    // Karen), and this page is the client's own.
    guestEmail: appt.guest_email,
  };
}

// The salon's own number, never Karen's: the guest is being told to call a person.
const CARD_DOWN = 'Online booking is unavailable right now. Please call 813.654.2055.';

/**
 * The card step's part of the page. The saved card's brand and last four are
 * here only with a valid signed link of the saved scope; without one the page learns
 * only that a card could be used, and sees it after a code.
 */
async function cardFields(db, tenant, appt, { linkGiven = false, link = null } = {}) {
  const held = isHeld(appt);
  // A link that may only add a new card (sent to an address typed for this
  // booking) offers nothing else: no saved card, and no code for one.
  const newOnly = Boolean(link && !link.saved);
  // Only a card that can be proved (a code to where it was saved) is offered.
  const saved = held && !newOnly ? await reusableCard(db, tenant.id, appt.contact_id) : null;
  return {
    cardSaved: Boolean(appt.card_pm_id),
    holdUntil: held ? appt.hold_until : null,
    lateCancelFeeCents: lateCancelFeeCents(appt),
    canUseSavedCard: Boolean(saved),
    consentText: held ? consentFor(tenant, appt.stylist_slug) : null,
    ...(linkGiven ? { linkValid: Boolean(link), ...(link ? { linkScope: link.saved ? 'saved' : 'new' } : {}) } : {}),
    ...(link?.saved && saved ? { savedCard: saved } : {}),
  };
}

/** Only a booking still waiting for its card can be given one. */
function assertHeld(appt) {
  if (appt.card_pm_id) throw new HttpError(409, 'Your card is saved and you are booked.', 'CARD_SAVED');
  if (!isHeld(appt)) throw new HttpError(409, 'Your held time was released. Please book again.', 'HOLD_RELEASED');
}

/**
 * Past appointments are history: they can be read, but not moved or undone.
 * Nor can one the salon has already marked, even before its time (a No Show
 * entered early): the guest's move would shift the day it was marked, and
 * their cancel would replace the mark (Boss's review, 2026-12-16).
 */
function assertChangeable(appt) {
  if (appt.status === 'cancelled') {
    throw new HttpError(409, 'That appointment has already been cancelled.');
  }
  if (new Date(appt.starts_at) <= new Date()) {
    throw new HttpError(409, 'That appointment has already started. Please call the salon.');
  }
  if (appt.status !== 'booked') {
    throw new HttpError(409, 'This appointment can no longer be changed online. Please call the salon.', 'NOT_BOOKED');
  }
}

export default handler({
  // With &from=YYYY-MM-DD[&to=], also the times it could move to: the same
  // stylist, the appointment's own length, and the rules of a new booking
  // (Google busy time left out), so the page offers nothing PATCH refuses.
  async GET(req, res) {
    const tenant = await tenantForRequest(req);
    const url = new URL(req.url, 'http://localhost');
    const step = url.searchParams.get('card');
    const session = url.searchParams.get('cs') || '';
    const link = url.searchParams.get('c');

    // A payment to approve (pay-link.js): the booking's own link first, then
    // that payment link, which must belong to this very booking.
    const approve = url.searchParams.get('approve');
    if (approve) {
      const appt = await load(pool(), req, tenant);
      return json(res, 200, await payLinkView(tenant, appt, approve));
    }

    if (step === 'choose' || (step === 'saved' && session)) {
      // The token first: nothing below runs for somebody without the link.
      const first = await load(pool(), req, tenant);
      // Opening the card step: a fresh hold, once.
      if (step === 'choose') await extendHoldOnce(pool(), first.id);
      // Back from Stripe: the card is read from Stripe's copy of the session,
      // and only if that session was made for this very booking. The webhook
      // may come later or never; both run safely twice. The pool, never a
      // client: confirmCard keeps its one released notice in its own
      // transaction.
      if (step === 'saved' && /^cs_[A-Za-z0-9_]{1,200}$/.test(session) && !first.card_pm_id) {
        await confirmCheckoutSession(pool(), tenant, session, { appointmentId: first.id })
          .catch((err) => console.error('card return not confirmed yet for', first.ref, err.message));
      }
    }

    return transaction(async (client) => {
      const appt = await load(client, req, tenant);
      const scope = link != null ? readCardLink(link, appt.id) : null;
      const out = {
        ...present(appt),
        // The page writes the hold's end on the salon's clock.
        timezone: tenant.timezone,
        ...await cardFields(client, tenant, appt, { link: scope, linkGiven: link != null }),
      };
      const from = url.searchParams.get('from');
      if (from && appt.status === 'booked' && new Date(appt.starts_at) > new Date()) {
        const fromDate = requireDate(from, 'Start date');
        const toDate = requireDate(url.searchParams.get('to') || fromDate, 'End date');
        try {
          const { days } = await availableSlots(client, tenant, {
            serviceSlug: appt.service_slug,
            stylistSlug: appt.stylist_slug,
            fromDate,
            toDate,
            excludeAppointmentId: appt.id,
            centro: false,
            google: true,
            length: { durationMin: appt.duration_min, bufferMin: appt.buffer_min, breaks: appt.breaks },
          });
          out.timezone = tenant.timezone;
          out.days = days.map((d) => ({ date: d.date, slots: d.slots.map((x) => x.start) }));
        } catch (err) {
          // Their stylist no longer takes this service, for instance: say
          // there is nothing to move to rather than failing the whole page.
          if (err.status !== 404) throw err;
          out.timezone = tenant.timezone;
          out.days = [];
        }
      }
      return json(res, 200, out);
    });
  },

  // The card step. Every action needs the booking's own link (ref and token),
  // and the saved card is reached only after a code or with a signed link.
  async POST(req, res) {
    const tenant = await tenantForRequest(req);
    const body = await readJson(req);
    const url = new URL(req.url, 'http://localhost');
    const db = pool();
    const appt = await load(db, req, tenant);
    const action = String(body.action || '');

    if (action === 'approve-pay' || action === 'approve-check') {
      const id = body.approve ?? url.searchParams.get('approve');
      return json(res, 200, await (action === 'approve-pay' ? approvePay : approveCheck)(tenant, appt, id));
    }

    if (action === 'card') {
      assertHeld(appt);
      await extendHoldOnce(db, appt.id);
      try {
        if (!cardFeesOn()) throw new Error('Stripe is not set up');
        const { url: checkout } = await startCardCheckout(db, tenant, appt.id, { origin: publicOrigin(req, tenant) });
        return json(res, 200, { url: checkout });
      } catch (err) {
        // The guest is told to call, so the time goes back on sale rather
        // than sitting held for somebody who cannot finish.
        console.error('card step unavailable for', appt.ref, err.message);
        await releaseHold(db, appt.id, 'card unavailable');
        throw new HttpError(503, CARD_DOWN, 'card_unavailable');
      }
    }

    // The card form inside the website's booking popup (2026-12-11, asked
    // for by RJ): the same Checkout, embedded, so the guest never leaves the
    // page; it is confirmed by the same return as the page's (?card=saved
    // &cs=) and by the webhook. Without a usable publishable key it is a 409
    // and the popup sends the guest to the page instead, the time still held.
    if (action === 'card-inline') {
      const pk = publishableKey();
      if (!pk) throw new HttpError(409, 'The card form is not set up here.', 'INLINE_OFF');
      assertHeld(appt);
      await extendHoldOnce(db, appt.id);
      try {
        if (!cardFeesOn()) throw new Error('Stripe is not set up');
        const { clientSecret, sessionId } = await startCardCheckout(db, tenant, appt.id, {
          origin: publicOrigin(req, tenant), embedded: true,
        });
        if (!clientSecret) throw new Error('Stripe gave no client secret');
        return json(res, 200, { clientSecret, sessionId, publishableKey: pk });
      } catch (err) {
        console.error('card form unavailable for', appt.ref, err.message);
        await releaseHold(db, appt.id, 'card unavailable');
        throw new HttpError(503, CARD_DOWN, 'card_unavailable');
      }
    }

    // Optional (card-offer.js): the visit is booked already, so nothing that
    // goes wrong here may give its time back or say it is not booked.
    if (action === 'card-offer') {
      if (!canOfferCard(appt)) throw new HttpError(409, 'There is no card to add to this visit here.', 'NO_CARD_OFFER');
      try {
        return json(res, 200, await startCardOffer(db, tenant, appt));
      } catch (err) {
        console.error('optional card form unavailable for', appt.ref, err.message);
        throw new HttpError(503, 'The card form is unavailable right now. You are booked.', 'CARD_OFFER_DOWN');
      }
    }

    if (action === 'card-code') {
      assertHeld(appt);
      if (!await reusableCard(db, tenant.id, appt.contact_id)) {
        throw new HttpError(409, 'There is no card on file to use. Please add a new card.', 'NO_SAVED_CARD');
      }
      return json(res, 200, await sendCardCode(db, tenant, appt));
    }

    if (action === 'card-verify') {
      assertHeld(appt);
      const card = await verifyCardCode(db, appt, body.code);
      return json(res, 200, { card });
    }

    if (action === 'card-use') {
      const link = body.c ?? url.searchParams.get('c');
      const scope = link != null ? readCardLink(link, appt.id) : null;
      if (link != null && !scope) {
        throw new HttpError(403, 'This link has expired. Please ask the salon for a new one, or add a new card.', 'BAD_LINK');
      }
      // Sent to an address typed for this booking: it was never proof of
      // whose card is on file, so it cannot attach one.
      if (scope && !scope.saved) {
        throw new HttpError(403, 'This link is for adding a new card.', 'LINK_NEW_ONLY');
      }
      await useSavedCard(db, tenant, appt.id, { source: link != null ? 'saved_link' : 'saved_code' });
      const now = await load(db, req, tenant);
      return json(res, 200, { ...present(now), ...await cardFields(db, tenant, now) });
    }

    throw new HttpError(400, 'Unknown action.');
  },

  async PATCH(req, res) {
    const tenant = await tenantForRequest(req);
    const body = await readJson(req);

    const requested = DateTime.fromISO(
      requireString(body.start, 'New appointment time', { max: 40 }),
      { setZone: true },
    );
    if (!requested.isValid) throw new HttpError(400, 'That appointment time is not valid.');
    const startsAt = requested.setZone(tenant.timezone);
    const newStylist = body.stylist && body.stylist !== 'any'
      ? requireId(body.stylist, 'Stylist')
      : null;

    const { appt, previousStart } = await transaction(async (client) => {
      const current = await load(client, req, tenant, { forUpdate: true });
      assertChangeable(current);

      // Ignore this booking when checking what is free, or a guest cannot
      // move their own appointment by fifteen minutes.
      const { days, stylists } = await availableSlots(client, tenant, {
        serviceSlug: current.service_slug,
        stylistSlug: newStylist ?? current.stylist_slug,
        fromDate: startsAt.toISODate(),
        toDate: startsAt.toISODate(),
        excludeAppointmentId: current.id,
        centro: false,   // our own hours, not a third party's
        google: true,    // a guest is not offered time a stylist is busy in Google
        length: { durationMin: current.duration_min, bufferMin: current.buffer_min, breaks: current.breaks },
      });

      const wanted = startsAt.toMillis();
      const slot = days.flatMap((d) => d.slots)
        .find((s) => DateTime.fromISO(s.start).toMillis() === wanted);
      if (!slot) {
        throw new HttpError(409, 'That time is no longer free. Please pick another.', SLOT_TAKEN);
      }
      const stylistId = slot.stylistIds[0];

      try {
        const { rows } = await client.query(
          `UPDATE appointments
              SET starts_at = $2,
                  stylist_id = $3,
                  during = tstzrange($2::timestamptz,
                                     $2::timestamptz + make_interval(mins => duration_min + buffer_min), '[)'),
                  updated_at = now()
            WHERE id = $1
            RETURNING *`,
          [current.id, startsAt.toISO(), stylistId],
        );

        const stylist = stylists.find((s) => s.id === stylistId);
        return {
          appt: {
            ...rows[0],
            stylist_name: stylist?.name ?? current.stylist_name,
            stylist_slug: stylist?.slug ?? current.stylist_slug,
            service_name: current.service_name,
            service_slug: current.service_slug,
            lines: current.lines,
          },
          previousStart: current.starts_at,
        };
      } catch (err) {
        if (err.code === EXCLUSION_VIOLATION) {
          throw new HttpError(409, 'That time has just been taken. Please pick another.', SLOT_TAKEN);
        }
        throw err;
      }
    });

    await nudgeQueue(appt.ref);
    try {
      await sendReschedule(appt, previousStart, tenant);
    } catch (err) {
      console.error('reschedule email failed for', appt.ref, err);
    }
    return json(res, 200, present(appt));
  },

  async DELETE(req, res) {
    const tenant = await tenantForRequest(req);
    const lateOk = new URL(req.url, 'http://localhost').searchParams.get('late') === 'ok';

    const appt = await transaction(async (client) => {
      const current = await load(client, req, tenant, { forUpdate: true });
      assertChangeable(current);
      // Inside the window the guest agreed to, the fee is said before the
      // booking is cancelled: the page shows it and asks again with late=ok.
      const fee = lateCancelFeeCents(current);
      if (fee != null && !lateOk) {
        const hours = current.policy.windowHours;
        const err = new HttpError(409,
          `Cancelling less than ${hours} hours before your appointment carries a $${(fee / 100).toFixed(2)} fee.`,
          'LATE_CANCEL');
        err.extra = { feeCents: fee };
        throw err;
      }
      const { rows } = await client.query(
        `UPDATE appointments
            SET status = 'cancelled', cancelled_at = now(), updated_at = now()
          WHERE id = $1
          RETURNING *`,
        [current.id],
      );
      // The guest was told the fee and cancelled anyway (late=ok): it goes up
      // for review at that figure, in this transaction, so the cancel never
      // commits without it. A cancel in good time carries none.
      if (fee != null) await flagFee(client, tenant, current, 'late_cancel', { via: 'guest' });
      return {
        ...rows[0],
        stylist_name: current.stylist_name,
        stylist_slug: current.stylist_slug,
        service_name: current.service_name,
        service_slug: current.service_slug,
        lines: current.lines,
      };
    });

    await nudgeQueue(appt.ref);
    try {
      await sendCancellation(appt, tenant);
    } catch (err) {
      console.error('cancellation email failed for', appt.ref, err);
    }
    return json(res, 200, present(appt));
  },
});
