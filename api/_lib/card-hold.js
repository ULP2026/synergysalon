/**
 * Holding a booking until the guest's card is saved (card on file).
 *
 * A booking for a stylist the no-show policy covers is stored as an ordinary
 * 'booked' appointment with `hold_until` set. Keeping the status as it is
 * means the no-overlap constraint already protects the held time, and no
 * query that reads statuses has to learn a new one. Saving a card clears
 * `hold_until` (that is a later step); a hold that runs out is cancelled by
 * releaseExpiredHolds, which frees the time again.
 *
 * With no active policy nothing here does anything, so a salon that never
 * switched the policy on books exactly as before.
 */
import { shopFrom } from './config.js';
import { hasColumn } from './db.js';
import { claimHoldReleased, manageUrl, sendConfirmation, sendHoldReleased } from './email.js';
import { mirrorToGoogle } from './google-mirror.js';
import { NOSHOW_CHAIRS_SQL } from './noshow-chairs.js';
import { consentText, isLateCancel, policyFor } from './noshow-policy.js';
import { createCustomer, createSetupCheckout, getCheckoutSession, getSetupIntent } from './stripe.js';
import { tenantById } from './tenant.js';
import { visitLinesSql, visitNameSql } from './visit.js';

/**
 * How long a booking is held for a card, by who made it. Online Checkout
 * lasts at least 30 minutes, so the hold outlives it by a few. A card link
 * sent from the desk or by Karen lasts 23 hours, inside Checkout's 24 hour
 * maximum.
 */
export const HOLD_MIN = { online: 35, staff: 1380, karen: 1380 };

// Stripe refuses a Checkout that expires sooner than 30 minutes from when it
// receives the request; the extra minute covers the time the call takes.
const MIN_CHECKOUT_MIN = 31;
// The hold ends this long after the Checkout does, so a guest who pays in the
// last seconds is not released from under their own card.
const HOLD_SLACK_MIN = 4;
// An open Checkout is reused only while the guest still has time to finish on it.
const REUSE_MARGIN_MIN = 2;

/** The policy that covers this stylist for every channel (online, desk, Karen), or null. */
export function holdApplies(tenant, stylistSlug) {
  return policyFor(tenant, stylistSlug);
}

/**
 * The tenant with its policy loaded. Callers that selected the salon by hand
 * (tests, older paths) do not carry it, and policyFor refuses that rather than
 * read it as 'off'; asking the database here keeps them booking correctly.
 */
export async function withPolicy(db, tenant) {
  if (Object.hasOwn(tenant, 'noshow_policy') && Object.hasOwn(tenant, 'noshow_chairs')) return tenant;
  // The chairs' own fees and logins come with it (noshow-chairs.js): policyFor
  // refuses one without the other.
  const { rows } = await db.query(
    `SELECT to_jsonb(tenants) -> 'noshow_policy' AS p, ${NOSHOW_CHAIRS_SQL} AS chairs FROM tenants WHERE id = $1::uuid`,
    [tenant.id],
  );
  return {
    ...tenant,
    noshow_policy: Object.hasOwn(tenant, 'noshow_policy') ? tenant.noshow_policy : (rows[0]?.p ?? null),
    noshow_chairs: rows[0]?.chairs ?? {},
  };
}

/**
 * Cancel holds whose time ran out without a card, and say so on the booking.
 * Returns how many were released. A booking whose card is saved is never
 * released, whatever its hold says. A database that has not had 065 yet has
 * none, and asking about the missing column would fail the caller's whole
 * transaction, so it is asked first.
 *
 * Inside a caller's transaction the update runs under a savepoint, so a
 * failure here cannot leave that transaction aborted (the error still
 * propagates). Outside one (a pool, or a client with no transaction open)
 * there is nothing to protect, and Postgres says so, which is fine.
 *
 * Neither this nor releaseHold flags a late-cancel fee: a held visit has no
 * card, so no fee was ever agreed (fees.js agreedPolicy), and it is the salon
 * giving the time back, not the guest cancelling.
 */
export async function releaseExpiredHolds(db, tenantId) {
  if (!await hasColumn('appointments', 'hold_until', db)) return 0;
  let guarded = false;
  if (typeof db.release === 'function') {
    try {
      await db.query('SAVEPOINT release_holds');
      guarded = true;
    } catch (err) {
      if (err.code !== '25P01') throw err;   // no transaction open: nothing to guard
    }
  }
  try {
    const { rowCount } = await db.query(
      `UPDATE appointments
          SET status = 'cancelled', cancelled_at = now(), updated_at = now(),
              notes = CASE WHEN COALESCE(notes, '') = '' THEN 'Released: no card saved'
                           ELSE notes || E'\n' || 'Released: no card saved' END
        WHERE tenant_id = $1::uuid AND status = 'booked'
          AND hold_until IS NOT NULL AND hold_until < now()
          AND card_pm_id IS NULL`,
      [tenantId],
    );
    if (guarded) await db.query('RELEASE SAVEPOINT release_holds');
    return rowCount;
  } catch (err) {
    if (guarded) await db.query('ROLLBACK TO SAVEPOINT release_holds');
    throw err;
  }
}

/** The public address Stripe sends the guest back to: the salon's own site, else this request's host. */
export function publicOrigin(req, tenant) {
  const site = shopFrom(tenant).site;
  if (site.startsWith('http')) return site;
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  const local = host === 'localhost' || host.startsWith('localhost:') || host.startsWith('127.0.0.1');
  return `${local ? 'http' : 'https'}://${host}`;
}

/**
 * Give back one held time, for a guest who cannot finish (Stripe is down or not
 * set up) and has been told to call the salon. The reason goes on the booking.
 */
export async function releaseHold(db, appointmentId, reason = 'no card saved') {
  await db.query(
    `UPDATE appointments
        SET status = 'cancelled', cancelled_at = now(), updated_at = now(),
            notes = CASE WHEN COALESCE(notes, '') = '' THEN 'Released: ' || $2::text
                         ELSE notes || E'\n' || 'Released: ' || $2::text END
      WHERE id = $1::uuid AND status = 'booked' AND hold_until IS NOT NULL AND card_pm_id IS NULL`,
    [appointmentId, reason],
  );
}

/**
 * Whether this booking session had a hold given back because the card step
 * was unavailable, within the length of a hold. Without it, a guest (or a
 * script) could re-hold the same time on every keystroke while Stripe is down.
 */
export async function holdCooling(db, tenantId, sessionId) {
  if (!sessionId) return false;
  const { rows } = await db.query(
    `SELECT 1 FROM appointments a
      WHERE a.tenant_id = $1::uuid AND to_jsonb(a) ->> 'booked_session_id' = $2::text
        AND a.status = 'cancelled' AND a.notes LIKE '%Released: card unavailable%'
        AND a.updated_at > now() - make_interval(mins => $3::int)
      LIMIT 1`,
    [tenantId, sessionId, HOLD_MIN.online],
  );
  return rows.length > 0;
}

/**
 * The card a returning client may reuse, or null when none is saved or it has
 * expired. A card is good through the end of the month printed on it.
 */
export async function savedCardFor(db, contactId, now = new Date()) {
  if (!contactId) return null;
  const { rows } = await db.query(
    `SELECT card_pm_id, card_brand, card_last4, card_exp_month, card_exp_year
       FROM contacts WHERE id = $1::uuid`,
    [contactId],
  );
  const c = rows[0];
  if (!c?.card_pm_id || !c.card_exp_month || !c.card_exp_year) return null;
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth() + 1;
  if (c.card_exp_year < year || (c.card_exp_year === year && c.card_exp_month < month)) return null;
  return { brand: c.card_brand, last4: c.card_last4, expMonth: c.card_exp_month, expYear: c.card_exp_year };
}

/**
 * Whether a card saved for this appointment may be written onto its contact
 * (and the contact's Stripe customer used for it). A website booking is
 * linked to a contact by the email or phone typed into the survey, which
 * anybody can type, so only a session that owns the contact counts: the
 * contact carries this booking's session id, written within the last day
 * (session_at; a session id with no time is not proof, since the survey once
 * wrote it onto any contact it matched). The desk and Karen choose the client
 * themselves, so theirs always do. Read through to_jsonb so a database
 * without session_at answers "not owned" instead of failing.
 */
export async function ownsContact(db, appointmentId) {
  const { rows: [r] } = await db.query(
    `SELECT a.contact_id,
            (a.channel::text = 'staff' OR to_jsonb(a) ->> 'booked_via' = 'karen'
             OR COALESCE(c.session_id IS NOT NULL AND c.session_id = to_jsonb(a) ->> 'booked_session_id'
                         AND (to_jsonb(c) ->> 'session_at')::timestamptz > now() - interval '24 hours', false)) AS own
       FROM appointments a LEFT JOIN contacts c ON c.id = a.contact_id
      WHERE a.id = $1::uuid`,
    [appointmentId],
  );
  return Boolean(r?.contact_id && r.own);
}

/**
 * The platform's Stripe customer a card for this booking is saved under: the
 * contact's own, made once and remembered, when the booking owns its contact
 * (ownsContact); otherwise one for this appointment alone, named as the
 * booking was typed, so a stranger's card never sits on the client's record
 * in Stripe either.
 */
export async function customerFor(db, tenant, contact, { own = true, appointment = null } = {}) {
  if (!own) {
    const made = await createCustomer({
      name: appointment.guest_name, email: appointment.guest_email, phone: appointment.guest_phone,
      tenantId: tenant.id, contactId: null, appointmentId: appointment.id, key: `cus-appt-${appointment.id}`,
    });
    return made.id;
  }
  if (contact.stripe_customer_id) return contact.stripe_customer_id;
  const made = await createCustomer({
    name: contact.name, email: contact.email, phone: contact.phone,
    tenantId: tenant.id, contactId: contact.id,
  });
  // Two requests may both have asked; the key made them the same customer, and
  // only the first write sticks.
  const { rows } = await db.query(
    `UPDATE contacts SET stripe_customer_id = COALESCE(stripe_customer_id, $2::text)
      WHERE id = $1::uuid RETURNING stripe_customer_id`,
    [contact.id, made.id],
  );
  return rows[0].stripe_customer_id;
}

/**
 * Stripe's page for saving a card against this appointment. Returns { url }.
 * The guest comes back to the manage page with the session's id, which the
 * page hands to confirmCheckoutSession: the card is read from Stripe's own
 * copy of that session, never from the redirect, and the webhook does the
 * same whenever it arrives (either may run first; both are safe twice).
 */
export async function startCardCheckout(db, tenant, appointmentId, { origin, expiresMin = MIN_CHECKOUT_MIN, embedded = false } = {}) {
  const { rows } = await db.query(
    `SELECT a.id, a.ref, a.manage_token, a.contact_id, a.hold_until,
            a.guest_name, a.guest_email, a.guest_phone,
            a.checkout_session_id, a.checkout_url,
            a.checkout_expires_at > now() + make_interval(mins => $3::int) AS checkout_open,
            s.slug AS stylist_slug,
            c.id AS c_id, c.name AS c_name, c.email AS c_email, c.phone AS c_phone,
            c.stripe_customer_id
       FROM appointments a
       JOIN stylists s ON s.id = a.stylist_id
       LEFT JOIN contacts c ON c.id = a.contact_id
      WHERE a.id = $1::uuid AND a.tenant_id = $2::uuid`,
    [appointmentId, tenant.id, REUSE_MARGIN_MIN],
  );
  const a = rows[0];
  if (!a) throw new Error('That appointment is not in this salon.');
  if (!a.c_id) throw new Error('A card needs a client to belong to.');
  // A Checkout still open for this booking is handed out again rather than
  // made anew: each new one would otherwise hold the time a little longer,
  // and asking over and over would keep it off sale for ever.
  // The popup's embedded form is a new session each time it opens (its
  // client secret is never stored), and only the first Checkout of either
  // kind may lengthen the hold (below), so asking again cannot keep the time
  // off sale.
  if (!embedded && a.checkout_open && a.checkout_url) return { url: a.checkout_url };
  // The policy and the chairs' own fees, whatever the caller loaded (withPolicy).
  const policy = holdApplies(await withPolicy(db, tenant), a.stylist_slug);
  if (!policy) throw new Error('No no-show policy covers this stylist.');

  const customer = await customerFor(db, tenant, {
    id: a.c_id, name: a.c_name, email: a.c_email, phone: a.c_phone, stripe_customer_id: a.stripe_customer_id,
  }, { own: await ownsContact(db, a.id), appointment: a });
  const minutes = Math.min(Math.max(expiresMin, MIN_CHECKOUT_MIN), 1380);
  const expiresAt = Math.floor(Date.now() / 1000) + minutes * 60;
  const page = (card) => `${manageUrl({ site: origin }, a.ref, a.manage_token)}&card=${card}`;
  const text = consentText(policy, tenant.name);
  const metadata = {
    appointment_id: a.id, ref: a.ref, tenant_id: tenant.id, contact_id: a.c_id, policy_version: String(policy.version),
  };
  // A new Checkout for the same appointment differs in its expiry, so the key
  // does too; the same request repeated in the same second is the same session.
  const session = await createSetupCheckout({
    customer,
    // Stripe fills in {CHECKOUT_SESSION_ID} itself; it must stay unencoded.
    successUrl: `${page('saved')}&cs={CHECKOUT_SESSION_ID}`,
    cancelUrl: page('cancelled'),
    expiresAt,
    consentText: text,
    metadata,
    idempotencyKey: `${embedded ? 'cse' : 'cs'}-${a.id}-${expiresAt}`,
    embedded,
  });

  await db.query(
    `UPDATE appointments
        SET checkout_session_id = $2::text, consent_at = now(), policy = $3::jsonb,
            checkout_url = $6::text, checkout_expires_at = to_timestamp($4::double precision),
            -- The hold must outlive the page it is waiting on, but only the
            -- first Checkout may lengthen it. checkout_session_id here is the
            -- row's value before this update, so of two first Checkouts at
            -- once only the one that updates first extends it.
            hold_until = CASE WHEN hold_until IS NULL OR checkout_session_id IS NOT NULL THEN hold_until
                              ELSE GREATEST(hold_until, to_timestamp($4::double precision) + make_interval(mins => $5::int)) END,
            updated_at = now()
      WHERE id = $1::uuid`,
    [a.id, session.id, JSON.stringify({ ...policy, consent: text }), expiresAt, HOLD_SLACK_MIN, session.url ?? null],
  );
  if (embedded) return { clientSecret: session.client_secret, sessionId: session.id };
  return { url: session.url };
}

/**
 * Where the guest goes to finish: always the manage page, whatever this
 * contact has saved, so the address says nothing about whether a card exists.
 * The page offers "Add a card" (startCardCheckout) or, to a returning client,
 * "Use my card on file" (confirmed by a code sent to the contact on record).
 */
export function cardStepUrl(db, tenant, appointment, { origin } = {}) {
  return `${manageUrl({ site: origin }, appointment.ref, appointment.manage_token)}&card=choose`;
}

/** Beside the button where a card is saved only to pay at the salon: no fee rides on it. */
export const cardKeptText = (salon) => `${salon} keeps this card for paying for your visits at the salon. It is not charged now, and you approve each payment first.`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Runs `fn` in a transaction of its own on a pool; a client the caller holds is used as it is. */
export async function inTransaction(db, fn) {
  if (typeof db.release === 'function' || typeof db.connect !== 'function') return fn(db);
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** The appointment as the guest emails want it: its stylist, and the visit named whole. */
export async function appointmentForEmail(db, appointmentId) {
  const { rows } = await db.query(
    `SELECT a.*, s.name AS stylist_name, ${visitNameSql()} AS service_name, ${visitLinesSql()} AS lines
       FROM appointments a
       JOIN stylists s ON s.id = a.stylist_id
       JOIN services v ON v.id = a.service_id
      WHERE a.id = $1::uuid`,
    [appointmentId],
  );
  return rows[0] || null;
}

/**
 * Onto the contact only when this booking owns it (ownsContact): a
 * booking linked by a typed email or phone keeps its card on the
 * appointment alone, enough for its own fee, and the client's record,
 * their saved card and their Stripe customer are left as they were.
 *
 * Where a code to reuse this card may later go (card-codes.js,
 * cardDestination): the email and phone entered for the booking that
 * saved it, by its guest or by the desk or Karen, never the contact's
 * current email or phone. A booking is matched to a contact by its email
 * or phone alone, so anybody typing the client's number rewrites those,
 * possibly while this guest is still at Stripe. Only a different card
 * writes anything: a second event, a retry or the manage page asking
 * again for the same card leaves the record exactly as it was.
 */
async function cardOntoContact(q, md, saver, card) {
  if (!saver.contact_id || !await ownsContact(q, md.appointment_id)) return;
  await q.query(
    `UPDATE contacts
        SET card_pm_id = $3::text, card_brand = $4::text, card_last4 = $5::text,
            card_exp_month = $6::int, card_exp_year = $7::int, card_saved_at = now(), card_on_file = true,
            card_email = NULLIF(btrim($8::text), ''), card_phone = NULLIF(btrim($9::text), ''),
            stripe_customer_id = COALESCE(stripe_customer_id, $10::text)
      WHERE id = $1::uuid AND tenant_id = $2::uuid AND card_pm_id IS DISTINCT FROM $3::text`,
    [saver.contact_id, md.tenant_id, card.pmId, card.brand, card.last4, card.expMonth, card.expYear,
      saver.guest_email ?? null, saver.guest_phone ?? null, card.customer],
  );
}

/**
 * A finished setup Checkout (or its SetupIntent) against the booking it was
 * made for. Returns 'confirmed', 'released' or 'ignored'.
 *
 * The appointment is the one the session's own metadata names, in the salon
 * the metadata names, never the one found by checkout_session_id: a guest may
 * have started several Checkouts, and only Stripe's copy of the finished one
 * says which card was saved for which booking. The card's details are read
 * from the SetupIntent's expanded payment method, which Stripe filled in.
 *
 * A live hold is confirmed by one UPDATE that only matches a booked hold with
 * no card yet, so it races safely with releaseExpiredHolds (which never
 * releases a row with a card) and with a second event for the same card. A
 * hold that was already released stays released, since its time may have been
 * sold since, but the card is still kept on the client, who chose to save it,
 * and they are told to book again, once, however many times it is asked.
 */
export async function confirmCard(db, session, { tenant = null } = {}) {
  if (!session || (session.mode && session.mode !== 'setup')) return 'ignored';
  const md = session.metadata || {};
  const si = session.setup_intent;
  if (!si || typeof si !== 'object' || si.status !== 'succeeded') return 'ignored';
  const pm = si.payment_method;
  if (!pm || typeof pm !== 'object' || !pm.id) return 'ignored';
  if (!UUID.test(String(md.appointment_id || '')) || !UUID.test(String(md.tenant_id || ''))) return 'ignored';
  if (tenant && tenant.id !== md.tenant_id) return 'ignored';
  // The customer the card was saved under, from Stripe's copy: the fee is
  // charged with this one, whatever the contact's own becomes later.
  const idOf = (v) => (typeof v === 'string' ? v : v?.id || null);
  const customer = idOf(session.customer) || idOf(si.customer) || idOf(pm.customer);
  const card = pm.card || {};
  const brand = card.brand || null;
  const last4 = card.last4 || null;
  const expMonth = Number.isInteger(card.exp_month) ? card.exp_month : null;
  const expYear = Number.isInteger(card.exp_year) ? card.exp_year : null;

  // The salon first: the released notice is claimed inside the transaction,
  // and its log row carries the subject written on the salon's clock.
  const salon = tenant || await tenantById(md.tenant_id).catch(() => null);

  // Offered after the visit was booked outright (card-offer.js): the card
  // goes onto it and nothing else changes. The confirmation went when they
  // booked, and a visit cancelled since, or one that has a card, is left be.
  if (md.optional === '1') {
    return inTransaction(db, async (q) => {
      const { rows: [a] } = await q.query(
        `UPDATE appointments
            SET card_pm_id = $3::text, card_brand = $4::text, card_last4 = $5::text,
                card_saved_at = now(), card_source = 'new', card_customer_id = $6::text
          WHERE id = $1::uuid AND tenant_id = $2::uuid
            AND status = 'booked' AND hold_until IS NULL AND card_pm_id IS NULL
          RETURNING contact_id, guest_email, guest_phone`,
        [md.appointment_id, md.tenant_id, pm.id, brand, last4, customer],
      );
      if (!a) return 'ignored';
      await cardOntoContact(q, md, a, { pmId: pm.id, brand, last4, expMonth, expYear, customer });
      return 'saved';
    });
  }

  const outcome = await inTransaction(db, async (q) => {
    const { rows: done } = await q.query(
      `UPDATE appointments
          SET card_pm_id = $3::text, card_brand = $4::text, card_last4 = $5::text,
              card_saved_at = now(), card_source = 'new', card_customer_id = $6::text,
              -- The policy was shown beside the button that saved the card,
              -- so that is the moment the guest agreed to it.
              consent_at = now(), hold_until = NULL, updated_at = now()
        WHERE id = $1::uuid AND tenant_id = $2::uuid
          AND status = 'booked' AND hold_until IS NOT NULL AND card_pm_id IS NULL
        RETURNING id, contact_id, guest_email, guest_phone`,
      [md.appointment_id, md.tenant_id, pm.id, brand, last4, customer],
    );
    let result = 'confirmed';
    let contactId = done[0]?.contact_id ?? null;
    let saver = done[0] ?? null;
    let released = null;
    if (!done.length) {
      // Locked, so two events for the same card (Stripe sends a session and
      // a SetupIntent event for each) take turns over the one notice below.
      const { rows } = await q.query(
        `SELECT id, status, card_pm_id, contact_id, guest_name, guest_email, guest_phone, starts_at
           FROM appointments WHERE id = $1::uuid AND tenant_id = $2::uuid FOR UPDATE`,
        [md.appointment_id, md.tenant_id],
      );
      const a = rows[0];
      // Already confirmed (by this card's other event, or another Checkout),
      // not this salon's, or never held: nothing to do and nothing to send.
      if (!a || a.card_pm_id || a.status !== 'cancelled') return { result: 'ignored' };
      result = 'released';
      contactId = a.contact_id;
      released = a;
      saver = a;
    }
    await cardOntoContact(q, md, { ...saver, contact_id: contactId }, { pmId: pm.id, brand, last4, expMonth, expYear, customer });
    // Only the first to get here sends it; later events and the guest's
    // return to the manage page find the claim and stay quiet.
    const claimId = released && salon ? await claimHoldReleased(q, released, salon) : null;
    return { result, claimId };
  });
  if (outcome.result === 'ignored') return 'ignored';

  // After the commit: a refused email or an unreachable Google must not undo
  // a saved card, so each failure is logged and the result stands.
  const appt = await appointmentForEmail(db, md.appointment_id).catch((err) => {
    console.error('card saved but the booking could not be read for its email', md.appointment_id, err.message);
    return null;
  });
  if (appt && salon && (outcome.result === 'confirmed' || outcome.claimId)) {
    try {
      if (outcome.result === 'confirmed') await sendConfirmation(appt, salon);
      else await sendHoldReleased(appt, salon, outcome.claimId);
    } catch (err) {
      console.error(`card ${outcome.result}: email failed for`, appt.ref, err.message);
    }
  }
  if (outcome.result === 'confirmed') {
    await mirrorToGoogle({ tenantId: md.tenant_id, appointmentId: md.appointment_id })
      .catch((err) => console.error('google mirror deferred', err.message));
  }
  return outcome.result;
}

/**
 * The one way in for a finished Checkout, by its id: the webhook, and the
 * manage page when the guest comes back from Stripe. The session is read from
 * Stripe, so nothing the caller sends decides which card or which booking.
 * The manage page passes its own appointment: a guest holding a session id
 * of somebody else's booking must not confirm that booking from their page.
 */
export async function confirmCheckoutSession(db, tenant, sessionId, { appointmentId = null } = {}) {
  if (!tenant?.id || !sessionId) return 'ignored';
  const session = await getCheckoutSession(sessionId);
  if (session?.metadata?.tenant_id !== tenant.id) return 'ignored';
  if (appointmentId && session?.metadata?.appointment_id !== appointmentId) return 'ignored';
  return confirmCard(db, session, { tenant });
}

/**
 * The fallback for a SetupIntent's own event, which names its card only by
 * id: the SetupIntent is read from Stripe with the card, and carries the same
 * metadata as its Checkout (setup_intent_data).
 */
export async function confirmSetupIntent(db, tenant, setupIntentId) {
  if (!tenant?.id || !setupIntentId) return 'ignored';
  const si = await getSetupIntent(setupIntentId);
  if (si?.metadata?.tenant_id !== tenant.id) return 'ignored';
  return confirmCard(db, { mode: 'setup', metadata: si.metadata, setup_intent: si }, { tenant });
}

// ── The manage page's card step ──────────────────────────────────────────

/**
 * Still waiting for its card: booked, held, no card, and the hold not run out.
 * A hold past its time is as good as released even before the next
 * releaseExpiredHolds gets to it, so nothing is attached to it.
 */
export function isHeld(appt, now = new Date()) {
  return Boolean(appt && appt.status === 'booked' && appt.hold_until && !appt.card_pm_id
    && new Date(appt.hold_until).getTime() > now.getTime());
}

/**
 * Opening the card step gives the guest a fresh online hold, once: a desk hold
 * of 23 hours is never shortened (GREATEST), and the mark means reloading the
 * page cannot keep a time off sale for ever. Returns whether it extended.
 */
export async function extendHoldOnce(db, appointmentId) {
  if (!await hasColumn('appointments', 'hold_extended_at', db)) return false;
  const { rowCount } = await db.query(
    `UPDATE appointments
        SET hold_until = GREATEST(hold_until, now() + make_interval(mins => $2::int)),
            hold_extended_at = now(), updated_at = now()
      WHERE id = $1::uuid AND status = 'booked' AND hold_until IS NOT NULL AND hold_until > now()
        AND card_pm_id IS NULL AND hold_extended_at IS NULL`,
    [appointmentId, HOLD_MIN.online],
  );
  return rowCount > 0;
}

/**
 * The fee a cancellation now would carry, in cents, or null. Read from the
 * policy kept on the appointment when its card was saved (what the guest
 * agreed to), never from today's settings, and only for a booking that has a
 * card: without one there was no agreement and nothing to charge.
 */
export function lateCancelFeeCents(appt, now = new Date()) {
  if (!appt || appt.status !== 'booked' || !appt.card_pm_id) return null;
  const p = appt.policy && typeof appt.policy === 'object' ? appt.policy : null;
  if (!p || !Number.isInteger(p.feeCents) || p.feeCents <= 0 || !Number.isInteger(p.windowHours)) return null;
  const starts = new Date(appt.starts_at);
  if (starts.getTime() <= now.getTime()) return null;
  return isLateCancel(starts, now, p) ? p.feeCents : null;
}

/** What the guest agrees to on the manage page, for this booking's stylist; null when no policy covers them. */
export function consentFor(tenant, stylistSlug) {
  const policy = holdApplies(tenant, stylistSlug);
  return policy ? consentText(policy, tenant.name) : null;
}
