/**
 * A card saved from a client's profile (Luis, 2026-12-03), so it can be used
 * at checkout without waiting for a booking that needs one. The client types
 * it into Stripe's own page on the salon's screen; the app never sees it.
 *
 * Nothing is agreed to but keeping the card for paying at the salon: no
 * no-show fee rides on it (that is the policy shown when a booking saves its
 * own). Nor does it answer for the client online: card_email and card_phone,
 * where a code to reuse a card would go (card-codes.js), are left empty,
 * because the desk's word for who is at the screen proves nobody's inbox.
 */
import { logChanges } from '../staff/_routes/contacts.js';
import { customerFor } from './card-hold.js';
import { query } from './db.js';
import { HttpError } from './http.js';
import { StripeError, cardFeesOn, createSetupCheckout, getCheckoutSession, getSetupIntent } from './stripe.js';
import { ticketCheckoutOn } from './visit-money.js';

const PROFILE = 'profile';
const OPEN_MIN = 31;   // Stripe's least is 30 from when it hears of it
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const canSaveCard = () => ticketCheckoutOn() && cardFeesOn();

/** Whether a session or SetupIntent in an event is one of these. */
export const isClientCard = (obj) => obj?.metadata?.saved_for === PROFILE;

/** "Visa ending 4242", as the activity says it. */
const named = (brand, last4) => `${brand ? brand[0].toUpperCase() + brand.slice(1) : 'Card'} ending ${last4 || '????'}`;

/** The console on the host this request came to: the address Stripe's page comes back to. */
function clientPage(req, id) {
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  const local = /^(localhost|127\.0\.0\.1)(:|$)/.test(host);
  return `${local ? 'http' : 'https'}://${host}${host.startsWith('app.') ? '' : '/staff'}/clients?client=${id}`;
}

/** Stripe's page for this client's card. Returns { url }. The caller has checked they are in the person's book. */
export async function startClientCard(req, tenant, user, contactId) {
  if (!ticketCheckoutOn()) throw new HttpError(409, 'Taking payment in the app is not switched on.', 'CHECKOUT_OFF');
  if (!cardFeesOn()) throw new HttpError(409, 'Cards are not switched on for this salon yet.', 'CHARGES_OFF');
  const { rows: [c] } = UUID.test(String(contactId || '')) ? await query(
    'SELECT id, name, email, phone, stripe_customer_id FROM contacts WHERE id = $1::uuid AND tenant_id = $2::uuid',
    [contactId, tenant.id]) : { rows: [] };
  if (!c) throw new HttpError(404, 'That client no longer exists.');
  const back = clientPage(req, c.id);
  const expiresAt = Math.floor(Date.now() / 1000) + OPEN_MIN * 60;
  try {
    const session = await createSetupCheckout({
      customer: await customerFor({ query }, tenant, c),
      // Stripe fills in {CHECKOUT_SESSION_ID} itself; it must stay unencoded.
      successUrl: `${back}&card=saved&cs={CHECKOUT_SESSION_ID}`,
      cancelUrl: `${back}&card=cancelled`,
      expiresAt,
      consentText: `${tenant.name} keeps this card for paying for your visits at the salon. It is not charged now, and you approve each payment first.`,
      metadata: { tenant_id: tenant.id, contact_id: c.id, saved_for: PROFILE, staff_id: user.id },
      idempotencyKey: `cs-client-${c.id}-${user.id}-${expiresAt}`,
    });
    return { url: session.url };
  } catch (err) {
    console.error('card page for a client not made', c.id, err.message);
    throw new HttpError(502, err instanceof StripeError && err.status ? `Stripe said: ${err.message}` : 'Stripe did not answer. Try again in a moment.');
  }
}

/**
 * Keeps the card a finished page saved. 'saved', or 'ignored' when there is
 * nothing new in it: not finished, another salon's, or already kept.
 *
 * A card made before the one now on file was saved is older news (a webhook
 * Stripe was slow to send), and never takes a newer card's place.
 */
async function keep(tenant, { metadata: md, setup_intent: si, customer }) {
  const pm = si && typeof si === 'object' && si.status === 'succeeded' ? si.payment_method : null;
  const cus = [customer, si?.customer, pm?.customer].map((v) => (typeof v === 'string' ? v : v?.id)).find(Boolean);
  if (!isClientCard({ metadata: md }) || md.tenant_id !== tenant.id || !UUID.test(String(md.contact_id || '')) || !pm?.id || !cus) return 'ignored';
  const card = pm.card || {};
  const { rows } = await query(
    `UPDATE contacts
        SET card_pm_id = $3::text, card_brand = $4::text, card_last4 = $5::text, card_exp_month = $6::int, card_exp_year = $7::int,
            card_saved_at = now(), card_on_file = true, card_email = NULL, card_phone = NULL,
            -- The customer it was saved under: Stripe charges a card only with its own.
            stripe_customer_id = $8::text, updated_at = now()
      WHERE id = $1::uuid AND tenant_id = $2::uuid AND card_pm_id IS DISTINCT FROM $3::text
        AND (card_saved_at IS NULL OR $9::bigint IS NULL OR to_timestamp($9::bigint) > card_saved_at)
      RETURNING id`,
    [md.contact_id, tenant.id, pm.id, card.brand || null, card.last4 || null,
      Number.isInteger(card.exp_month) ? card.exp_month : null, Number.isInteger(card.exp_year) ? card.exp_year : null,
      cus, Number.isInteger(pm.created) ? pm.created : null]);
  if (!rows.length) return 'ignored';
  const { rows: [who] } = UUID.test(String(md.staff_id || ''))
    ? await query('SELECT id, name FROM staff_users WHERE id = $1::uuid AND tenant_id = $2::uuid', [md.staff_id, tenant.id]) : { rows: [] };
  await logChanges(query, tenant.id, md.contact_id, who, [{ field: 'card_saved', old: null, new: named(card.brand, card.last4) }]);
  return 'saved';
}

/** From Stripe's webhook: the card is read from Stripe, never from the event, which names it only by id. */
export async function onClientCard(tenant, type, obj) {
  if (type === 'setup_intent.succeeded') {
    const si = await getSetupIntent(obj.id);
    return keep(tenant, { metadata: si?.metadata, setup_intent: si });
  }
  return keep(tenant, await getCheckoutSession(obj.id));
}

/** The console back from Stripe's page. { ok, card }: the card now on file, or ok false when the page was not finished. */
export async function confirmClientCard(tenant, contactId, sessionId) {
  if (!/^cs_[A-Za-z0-9_]{1,255}$/.test(String(sessionId || ''))) throw new HttpError(400, 'That is not a card page.');
  const session = await getCheckoutSession(sessionId).catch((err) => {
    if (err instanceof StripeError && err.status === 404) return null;
    throw new HttpError(502, 'Stripe did not answer. The card shows here once it does.');
  });
  if (session?.metadata?.contact_id !== contactId || session.metadata.tenant_id !== tenant.id || session.setup_intent?.status !== 'succeeded') {
    return { ok: false, card: null };
  }
  await keep(tenant, session);
  const { rows: [c] } = await query(
    'SELECT card_on_file, card_pm_id, card_brand, card_last4, card_exp_month, card_exp_year FROM contacts WHERE id = $1::uuid', [contactId]);
  const card = savedCardView(c);
  return { ok: Boolean(card), card };
}

/** The card on a client's record as the team may see it, or null. Switched off on the profile, it is not used, so not shown. */
export const savedCardView = (c) => (c?.card_pm_id && c.card_on_file !== false
  ? { brand: c.card_brand, last4: c.card_last4, expMonth: c.card_exp_month, expYear: c.card_exp_year } : null);
