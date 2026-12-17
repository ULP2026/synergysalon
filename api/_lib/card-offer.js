/**
 * The card form at online booking when no no-show policy covers the visit
 * (RJ, 2026-12-17: every guest is asked, and it is optional unless the
 * stylist's policy is on).
 *
 * The visit is booked before the form opens, is never held for it, and
 * stays booked whatever becomes of it. No policy is shown, so none is kept on
 * the visit, and without one no no-show or late-cancel fee can be put up for
 * review (agreedPolicy in fees.js, lateCancelFeeCents in card-hold.js): a
 * card saved here only pays at Checkout, with the client's signature. It is
 * kept by confirmCard, as every card from the website is.
 */
import { cardKeptText, customerFor, ownsContact } from './card-hold.js';
import { canSaveCard } from './client-card.js';
import { createSetupCheckout, publishableKey } from './stripe.js';
import { savedCardCheckoutOn } from './visit-money.js';

const OPEN_MIN = 31;   // Stripe's least is 30 from when it hears of it

/** Only where the card could then be used, and the form can open in the popup. */
export const cardOfferOn = () => canSaveCard() && savedCardCheckoutOn() && Boolean(publishableKey());

/** A visit still to come, booked outright (a held one needs its card) and with no card on it. */
export const canOfferCard = (appt, now = new Date()) => Boolean(cardOfferOn()
  && appt?.contact_id && (appt.status ?? 'booked') === 'booked' && !appt.hold_until && !appt.card_pm_id
  && new Date(appt.starts_at) > now);

/** The embedded form for this visit. Writes nothing on it: the guest may well skip it. */
export async function startCardOffer(db, tenant, appt) {
  const { rows: [c] } = await db.query(
    'SELECT id, name, email, phone, stripe_customer_id FROM contacts WHERE id = $1::uuid AND tenant_id = $2::uuid',
    [appt.contact_id, tenant.id]);
  if (!c) throw new Error('A card needs a client to belong to.');
  const customer = await customerFor(db, tenant, c, { own: await ownsContact(db, appt.id), appointment: appt });
  const expiresAt = Math.floor(Date.now() / 1000) + OPEN_MIN * 60;
  const session = await createSetupCheckout({
    customer,
    expiresAt,
    consentText: cardKeptText(tenant.name),
    metadata: { appointment_id: appt.id, ref: appt.ref, tenant_id: tenant.id, contact_id: c.id, optional: '1' },
    idempotencyKey: `cso-${appt.id}-${expiresAt}`,
    embedded: true,
  });
  if (!session.client_secret) throw new Error('Stripe gave no client secret');
  return { clientSecret: session.client_secret, sessionId: session.id, publishableKey: publishableKey() };
}
