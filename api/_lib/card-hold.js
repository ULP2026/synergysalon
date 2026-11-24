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
import { manageUrl } from './email.js';
import { consentText, policyFor } from './noshow-policy.js';
import { createCustomer, createSetupCheckout } from './stripe.js';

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
  if (Object.hasOwn(tenant, 'noshow_policy')) return tenant;
  const { rows } = await db.query(
    "SELECT to_jsonb(tenants) -> 'noshow_policy' AS p FROM tenants WHERE id = $1::uuid",
    [tenant.id],
  );
  return { ...tenant, noshow_policy: rows[0]?.p ?? null };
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
      WHERE a.tenant_id = $1::uuid AND to_jsonb(a) ->> 'hold_session_id' = $2::text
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

/** The platform's Stripe customer for this contact, made once and remembered. */
async function customerFor(db, tenant, contact) {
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
 * The guest comes back to the manage page, which reads the card from Stripe's
 * own webhook, never from this redirect.
 */
export async function startCardCheckout(db, tenant, appointmentId, { origin, expiresMin = MIN_CHECKOUT_MIN } = {}) {
  const { rows } = await db.query(
    `SELECT a.id, a.ref, a.manage_token, a.contact_id, a.hold_until,
            s.slug AS stylist_slug,
            c.id AS c_id, c.name AS c_name, c.email AS c_email, c.phone AS c_phone,
            c.stripe_customer_id
       FROM appointments a
       JOIN stylists s ON s.id = a.stylist_id
       LEFT JOIN contacts c ON c.id = a.contact_id
      WHERE a.id = $1::uuid AND a.tenant_id = $2::uuid`,
    [appointmentId, tenant.id],
  );
  const a = rows[0];
  if (!a) throw new Error('That appointment is not in this salon.');
  if (!a.c_id) throw new Error('A card needs a client to belong to.');
  const policy = holdApplies(tenant, a.stylist_slug);
  if (!policy) throw new Error('No no-show policy covers this stylist.');

  const customer = await customerFor(db, tenant, {
    id: a.c_id, name: a.c_name, email: a.c_email, phone: a.c_phone, stripe_customer_id: a.stripe_customer_id,
  });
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
    successUrl: page('saved'),
    cancelUrl: page('cancelled'),
    expiresAt,
    consentText: text,
    metadata,
    idempotencyKey: `cs-${a.id}-${expiresAt}`,
  });

  await db.query(
    `UPDATE appointments
        SET checkout_session_id = $2::text, consent_at = now(), policy = $3::jsonb,
            -- The hold must outlive the page it is waiting on.
            hold_until = CASE WHEN hold_until IS NULL THEN NULL
                              ELSE GREATEST(hold_until, to_timestamp($4::double precision) + make_interval(mins => $5::int)) END,
            updated_at = now()
      WHERE id = $1::uuid`,
    [a.id, session.id, JSON.stringify({ ...policy, consent: text }), expiresAt, HOLD_SLACK_MIN],
  );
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
