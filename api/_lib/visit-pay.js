/**
 * Taking payment for a visit on its ticket (Luis, 2026-12-01 to 12-03,
 * ClickUp 1k58pwrfa1g): a card on file, cash, or a card run outside the app.
 * The share, the rent and the balance are visit-money.js's; this is the visit
 * and the money's way in and out.
 *
 *   - The server works out what the visit costs from its own ticket. The
 *     screen sends the total it showed, and one that no longer matches is
 *     refused: nobody is charged a figure they did not see.
 *   - A card is charged only for a client who has been shown the total and
 *     the card's last 4 and agreed, which the request has to say, and to the
 *     card it names. Nothing here runs by itself.
 *   - The visit is locked while a payment starts, and the database allows one
 *     live payment a visit, so two presses make one. `requestId` is the
 *     press: sent again, it answers with the payment it already made.
 *   - Each try at a card is its own row, whose id is Stripe's idempotency key
 *     and metadata. An answer lost on the way leaves it `charging`, which
 *     blocks everything else, and Stripe is asked what became of it; it is
 *     never sent again. Only money Stripe certainly did not take is `failed`.
 *
 * TICKET_CHECKOUT (visit-money.js) is the switch. Off, nothing new is taken;
 * what was already taken can still be looked at, finished and refunded.
 */
import { logChanges } from '../staff/_routes/contacts.js';
import { UNIQUE_VIOLATION, query, transaction } from './db.js';
import { sendReceipt, sendVisitPaymentAlert } from './email.js';
import { REFUSED_WORDS, UUID, approveRefusal, cancelOpenIntent, decidingChairIds, definiteRefusal } from './fees.js';
import { HttpError } from './http.js';
import { chairHasLoginSql } from './noshow-chairs.js';
import { arrangementFrom } from './noshow-policy.js';
import { seesAll } from './scope.js';
import { chargeWithItsFee } from './settlement.js';
import {
  StripeError, cardFeesOn, chargePresent, findPaymentIntent, getCharge, getPaymentIntent, refundCharge, stripeReady,
} from './stripe.js';
import { tenantById } from './tenant.js';
import { recordShare, savedCardCheckoutOn, ticketCheckoutOn } from './visit-money.js';
import { visitLines, visitLinesSql, visitNameSql } from './visit.js';

export const TIP_PCTS = [15, 20, 25];            // and a custom amount, or none
export const LIVE = ['charging', 'paid', 'disputed'];
export const LINK_MINUTES = 30;                  // a pay link, and a client confirming with their bank, wait this long
const METHODS = ['card', 'cash', 'outside_card'];
const CLOSED = ['cancelled', 'no_show'];
const CARD_MIN = 50;                             // Stripe takes no less, in cents
const MAX_TIP = 1000000;                         // $10,000: a typo guard, as a price has
const LOOK_AFTER_MS = 15000;                     // a charge still going is asked about from then
const GIVE_UP_MS = 10 * 60000;                   // one Stripe has no trace of by then was never made

const dollars = (cents) => `$${(cents / 100).toFixed(2)}`;
const SIGNATURE_MAX = 200 * 1024;                // characters of a data URL: a signature, not a photo
const PNG_MAGIC = '89504e470d0a1a0a';
const BRANDS = { visa: 'Visa', mastercard: 'Mastercard', amex: 'American Express', discover: 'Discover',
  diners: 'Diners Club', jcb: 'JCB', unionpay: 'UnionPay' };
const brandName = (b) => {
  const k = String(b || '').toLowerCase();
  return BRANDS[k] || (k ? k[0].toUpperCase() + k.slice(1) : 'card');
};

/**
 * The words a client signs to pay with a saved card. Built here from what is
 * about to be charged, never taken from the browser; the client's screen
 * writes the same sentence (staff/index.html, consentWords), and what is
 * stored is this one.
 */
export const consentLine = ({ salon, totalCents, brand, last4 }) =>
  `I agree to pay ${dollars(totalCents)} to ${salon} today with my ${brandName(brand)} ending ${last4} for this visit.`;

/** A PNG data URL of a signature, or null: anything else is not one. */
function signatureFrom(consent) {
  const sig = consent && typeof consent === 'object' ? consent.signature : null;
  const head = 'data:image/png;base64,';
  if (typeof sig !== 'string' || !sig.startsWith(head) || sig.length > SIGNATURE_MAX) return null;
  const bytes = Buffer.from(sig.slice(head.length), 'base64');
  return bytes.length > 8 && bytes.subarray(0, 8).toString('hex') === PNG_MAGIC ? sig : null;
}
const total = (p) => p.service_cents + p.tip_cents;
export const refuse = (code, message) => ({ code, message });
export const stop = (why, extra) => Object.assign(new HttpError(409, why.message, why.code), extra ? { extra } : null);

// Money Stripe took that needs a person; the code stays on the payment.
const ERRORS = {
  paid_twice: 'This card was charged after the visit had been paid another way. Refund it in Stripe.',
  charge_mismatch: 'Stripe charged an amount that does not match this payment. Check it in Stripe.',
};

/** A payment as the screens see it: the card's brand and last 4, never an id of Stripe's. */
export const paymentView = (p) => ({
  id: p.id,
  method: p.method,
  keptBy: p.kept_by,
  status: p.status,
  card: p.method === 'card' ? { brand: p.card_brand, last4: p.card_last4 } : null,
  serviceCents: p.service_cents,
  tipCents: p.tip_cents,
  totalCents: total(p),
  refundedCents: p.refunded_cents,
  error: ERRORS[p.error] || p.error || null,
  by: p.authorized_by_name,
  at: p.charged_at || p.authorized_at,
  receiptSentAt: p.receipt_sent_at,
  // What the client agreed to, for a saved card paid with since item 3.
  consent: p.consent_via
    ? { via: p.consent_via, at: p.consent_at, text: p.consent_text, signature: p.consent_signature }
    : null,
});

/** Every payment and try on a visit, newest first. */
export async function paymentsFor(appointmentId, db = { query }) {
  const { rows } = await db.query(
    'SELECT * FROM visit_payments WHERE appointment_id = $1::uuid ORDER BY created_at DESC, id', [appointmentId]);
  return rows;
}
const paymentById = async (id) => (await query('SELECT * FROM visit_payments WHERE id = $1::uuid', [id])).rows[0];
export const answer = async (id) => {
  const p = await paymentById(id);
  return { ok: p.status === 'paid', payment: paymentView(p) };
};

export async function visitFor(db, tenant, ref, { lock = false } = {}) {
  const { rows: [a] } = await db.query(
    `SELECT a.id, a.ref, a.status, a.starts_at, a.price_cents, a.contact_id, a.stylist_id, a.guest_name, a.guest_email,
            a.hold_until, a.card_pm_id, a.card_brand, a.card_last4, a.card_customer_id,
            ${visitLinesSql()} AS lines, ${visitNameSql()} AS service_name, v.slug AS service_slug,
            s.name AS stylist_name, s.pay_type, s.stylist_pct, s.rent_cents, s.rent_period,
            to_char(s.rent_starts_on, 'YYYY-MM-DD') AS rent_starts_on, ${chairHasLoginSql('s')} AS has_login,
            c.name AS contact_name, c.email AS contact_email, c.stripe_customer_id,
            c.card_on_file IS NOT FALSE AS client_card_on, c.card_pm_id AS client_pm_id, c.card_brand AS client_brand, c.card_last4 AS client_last4,
            (c.card_exp_year, c.card_exp_month) >= (EXTRACT(YEAR FROM now())::int, EXTRACT(MONTH FROM now())::int) AS client_card_good,
            (SELECT array_agg(h.slug) FROM services h WHERE h.tenant_id = a.tenant_id AND to_jsonb(h) ->> 'price_unit' = 'hour') AS hourly,
            (SELECT jsonb_build_object('pm', n.card_pm_id, 'customer', n.card_customer_id, 'brand', n.card_brand, 'last4', n.card_last4)
               FROM appointments n
              WHERE n.contact_id = a.contact_id AND n.tenant_id = a.tenant_id AND n.stylist_id = a.stylist_id AND n.id <> a.id
                AND n.status = 'booked' AND n.starts_at >= now()
                AND n.card_pm_id IS NOT NULL AND n.card_customer_id IS NOT NULL AND n.card_last4 IS NOT NULL
              ORDER BY n.starts_at LIMIT 1) AS upcoming_card
       FROM appointments a
       JOIN stylists s ON s.id = a.stylist_id
       JOIN services v ON v.id = a.service_id
       LEFT JOIN contacts c ON c.id = a.contact_id
      WHERE a.tenant_id = $1::uuid AND a.ref = $2::text
      ${lock ? 'FOR NO KEY UPDATE OF a' : ''}`,
    [tenant.id, ref]);
  if (!a) throw new HttpError(404, 'No appointment with that reference.');

  const hourly = new Set(a.hourly || []);
  const saved = Array.isArray(a.lines) && a.lines.length ? a.lines : null;
  a.bill = saved
    ? saved.map((l) => ({
      name: String(l?.name || 'Service'), priceCents: Number.isInteger(l?.priceCents) ? l.priceCents : null, perHour: hourly.has(l?.slug),
    }))
    : visitLines(null, a.service_name).map((l, i, all) => ({
      name: l.name, priceCents: all.length === 1 ? a.price_cents : null, perHour: all.length === 1 && hourly.has(a.service_slug),
    }));
  // Booked before its services were itemized, only the whole was recorded.
  a.serviceCents = a.price_cents;
  if (saved) a.serviceCents = a.bill.every((l) => l.priceCents != null) ? a.bill.reduce((n, l) => n + l.priceCents, 0) : null;
  a.arrangement = arrangementFrom({
    payType: a.pay_type,
    stylistPct: a.stylist_pct == null ? null : Number(a.stylist_pct),
    rentCents: a.rent_cents,
    rentPeriod: a.rent_period,
    rentStartsOn: a.rent_starts_on,
  });
  // The card saved for this visit first, then the one on the client's record.
  a.cards = [];
  if (a.card_pm_id && a.card_customer_id) {
    a.cards.push({ card: 'visit', pm: a.card_pm_id, customer: a.card_customer_id, brand: a.card_brand, last4: a.card_last4 });
  }
  // Card on file switched off on the profile means it is not to be used.
  if (a.client_pm_id && a.client_card_on && a.stripe_customer_id && a.client_card_good && a.client_pm_id !== a.card_pm_id) {
    a.cards.push({ card: 'client', pm: a.client_pm_id, customer: a.stripe_customer_id, brand: a.client_brand, last4: a.client_last4 });
  }
  // With no card of their own, the one saved on their next visit in this
  // chair, as their profile shows it (contacts.js, visitCard); charged under
  // the customer it was saved with, and never copied onto the client.
  const up = a.upcoming_card;
  if (!a.client_pm_id && up && !a.cards.some((c) => c.pm === up.pm)) {
    a.cards.push({ card: 'upcoming', pm: up.pm, customer: up.customer, brand: up.brand, last4: up.last4 });
  }
  return a;
}

const LIVE_WHY = {
  paid: refuse('PAID', 'This visit has been paid for.'),
  charging: refuse('CHARGING', 'A card payment for this visit is still going through. Check it before taking another.'),
  disputed: refuse('DISPUTED', "This visit's payment is being disputed with the client's bank."),
};

/** Why this visit cannot be paid for now, or null. The screen and the press both ask here. */
export function whyNot(tenant, a, live) {
  if (live) return LIVE_WHY[live.status];
  if (!ticketCheckoutOn()) return refuse('CHECKOUT_OFF', 'Taking payment in the app is not switched on.');
  if (a.status === 'cancelled') return refuse('VISIT_STATUS', 'This visit is cancelled. Reopen it to take payment.');
  if (a.status === 'no_show') return refuse('VISIT_STATUS', 'This visit is marked a no-show. Mark it done if the client came.');
  // Whatever the time: a held visit is cancelled in bulk when its hold runs
  // out, which must never meet one that was paid for.
  if (a.hold_until && !a.card_pm_id) {
    return refuse('AWAITING_CARD', 'This visit is still waiting for the client to save a card, so it is not confirmed yet.');
  }
  // Any day, before the visit too (RJ, 2026-12-16; it used to wait for the
  // day). What it leaves the stylist waits for the visit: payableSql.
  if (!a.has_login) return refuse('NO_LOGIN', `${a.stylist_name} has no login in the app yet, so payment cannot be taken for them here.`);
  if (!a.arrangement) return refuse('NO_PAY', `Set how ${a.stylist_name} is paid first: Settings, Money, Stylist pay.`);
  if (a.serviceCents == null) return refuse('NOT_PRICED', 'Give every service on the ticket a price first.');
  return null;
}

/** Why a card cannot be used, when the visit itself can be paid for. */
export function whyNoCard(a) {
  if (!cardFeesOn()) return refuse('CHARGES_OFF', 'Card charges are not switched on yet.');
  if (!savedCardCheckoutOn()) return refuse('SAVED_CARD_OFF', 'Paying with a saved card is not switched on yet.');
  if (!a.cards.length) return refuse('NO_CARD', 'There is no card saved for this client.');
  return null;
}

/** What the checkout screen shows. */
export async function checkoutFor(tenant, user, ref) {
  const a = await visitFor({ query }, tenant, ref);
  let rows = await paymentsFor(a.id);
  if (!ticketCheckoutOn() && !rows.length) return { on: false };
  // Looking is enough to find out what became of a charge nobody heard back about.
  if (await catchUp(rows)) rows = await paymentsFor(a.id);
  const live = rows.find((p) => LIVE.includes(p.status)) || null;
  const why = whyNot(tenant, a, live);
  const way = (reason) => ({ ok: !why && !reason, why: why || reason });
  return {
    on: ticketCheckoutOn(),
    ref: a.ref,
    visitStatus: a.status,
    startsAt: a.starts_at,
    client: a.contact_name || a.guest_name,
    salon: tenant.name,
    email: a.contact_email || a.guest_email || null,
    stylist: a.stylist_name,
    lines: a.bill,
    serviceCents: a.serviceCents,
    tipChoices: a.serviceCents ? TIP_PCTS.map((pct) => ({ pct, cents: Math.round((a.serviceCents * pct) / 100) })) : [],
    cards: a.cards.map(({ card, brand, last4 }) => ({ card, brand, last4 })),
    canPay: !why,
    why,
    methods: { card: way(whyNoCard(a)), cash: way(null), outside_card: way(null) },
    payment: live ? paymentView(live) : null,
    payments: rows.map(paymentView),
    // Asking is for anyone who can open the ticket; the owner or an admin approves it (refund-requests.js).
    canRefund: true,
    canEditTicket: ticketCheckoutOn() && !live && !CLOSED.includes(a.status),
  };
}

/** Takes payment. Answers { ok, payment }: not ok is a card refused, or one still going through. */
export async function payVisit(tenant, user, ref, body) {
  const { method, requestId, tipCents, totalCents, keptBy } = body;
  if (!METHODS.includes(method)) throw new HttpError(400, 'Choose how the client is paying.');
  if (!UUID.test(String(requestId || ''))) throw new HttpError(400, 'Send a requestId with this.');
  if (!Number.isInteger(tipCents) || tipCents < 0 || tipCents > MAX_TIP) throw new HttpError(400, 'That tip is not an amount.');
  if (!Number.isInteger(totalCents) || totalCents < 0) throw new HttpError(400, 'Send the total the client was shown.');
  const byCard = method === 'card';
  if (byCard && body.authorized !== true) {
    throw new HttpError(400, "Show the client the total and the card's last 4 digits and get their yes first.", 'NOT_AUTHORIZED');
  }
  // The client's own signature under the words (Chief, item 3): a desk's yes is not theirs.
  const signature = byCard ? signatureFrom(body.consent) : null;
  if (byCard && !signature) throw new HttpError(400, 'The client has to sign to pay with a saved card.', 'NO_CONSENT');
  // A signature is for the total the client saw when they signed (Boss's
  // review of item 3): the screen sends it with the picture, and a total
  // that has moved since (a new tip) needs them to sign again.
  const signedCents = byCard ? body.consent.cents : null;
  if (byCard && !Number.isInteger(signedCents)) throw new HttpError(400, 'The client has to sign for the total.', 'NO_CONSENT');
  if (!byCard && !['salon', 'stylist'].includes(keptBy)) throw new HttpError(400, 'Say who kept the money: the salon or the stylist.');
  const used = () => new HttpError(409, 'That request was already used for another payment.', 'REQUEST_USED');

  let made;
  try {
    made = await transaction(async (c) => {
      const a = await visitFor(c, tenant, ref, { lock: true });
      const { rows: [seen] } = await c.query('SELECT * FROM visit_payments WHERE request_id = $1::uuid', [requestId]);
      if (seen) {
        if (seen.appointment_id !== a.id || seen.method !== method || total(seen) !== totalCents || seen.tip_cents !== tipCents) throw used();
        return { p: seen, again: true };
      }
      const { card, due } = await checkTry(c, tenant, a, { byCard, card: body.card, last4: body.last4, tipCents, totalCents });
      if (byCard && signedCents !== due) {
        throw stop(refuse('TOTAL_CHANGED', `The client signed for ${dollars(signedCents)} and the total is ${dollars(due)}. Ask them to sign again.`),
          { serviceCents: a.serviceCents, totalCents: due });
      }
      // Recorded with its share in one go, which locks the stylist: locked
      // here first, or two visits paid at once each wait on the other.
      if (!byCard) await c.query('SELECT 1 FROM stylists WHERE id = $1::uuid FOR UPDATE', [a.stylist_id]);
      const { rows: [p] } = await c.query(
        `INSERT INTO visit_payments (tenant_id, appointment_id, stylist_id, request_id, method, status, service_cents, tip_cents, lines,
                                     arrangement, kept_by, card_pm_id, card_customer_id, card_brand, card_last4,
                                     charged_at, authorized_by, authorized_by_name,
                                     consent_via, consent_text, consent_signature, consent_cents, consent_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::text, $6::text, $7::int, $8::int, $9::jsonb,
                 $10::jsonb, $11::text, $12::text, $13::text, $14::text, $15::text,
                 CASE WHEN $6::text = 'paid' THEN now() END, $16::uuid, $17::text,
                 $18::text, $19::text, $20::text, $21::int, CASE WHEN $18::text IS NULL THEN NULL ELSE now() END)
         RETURNING *`,
        [tenant.id, a.id, a.stylist_id, requestId, method, byCard ? 'charging' : 'paid', a.serviceCents, tipCents, JSON.stringify(a.bill),
          JSON.stringify(a.arrangement), byCard ? null : keptBy, card?.pm ?? null, card?.customer ?? null, card?.brand ?? null,
          card?.last4 ?? null, user.id, user.name || user.email,
          byCard ? 'signature' : null,
          byCard ? consentLine({ salon: tenant.name, totalCents: due, brand: card.brand, last4: card.last4 }) : null,
          signature, byCard ? due : null]);
      if (!byCard) await recordShare(c, p.id);
      return { p };
    });
  } catch (err) {
    // One request sent for two visits at once: the second loses.
    if (err.code === UNIQUE_VIOLATION) throw used();
    throw err;
  }
  const { p, again } = made;
  if (again) await catchUp([p]);
  else if (byCard) await charge(p);
  else await nowPaid(p.id);
  return answer(p.id);
}

/**
 * Whether this visit can be paid now as asked, and with what: the card named
 * (by its place, checked by its last 4) and the total the client was shown,
 * worked out again here. Throws the refusal; a payment and a pay link both
 * ask it, under the visit's lock.
 */
export async function checkTry(c, tenant, a, { byCard, card: which, last4, tipCents, totalCents }) {
  const live = (await paymentsFor(a.id, c)).find((p) => LIVE.includes(p.status));
  const why = whyNot(tenant, a, live) || (byCard ? whyNoCard(a) : null);
  if (why) throw stop(why);
  const card = byCard ? a.cards.find((x) => x.card === which) : null;
  if (byCard && !card) throw stop(refuse('NO_CARD', 'That card is no longer saved. Open checkout again.'));
  if (byCard && card.last4 !== last4) {
    throw stop(refuse('CARD_CHANGED', `The saved card ends ${card.last4}. Show it to the client again.`), { last4: card.last4 });
  }
  const due = a.serviceCents + tipCents;
  if (due !== totalCents) {
    throw stop(refuse('TOTAL_CHANGED', `The total is now ${dollars(due)}. Show it to the client again.`),
      { serviceCents: a.serviceCents, totalCents: due });
  }
  if (due === 0) throw stop(refuse('NOTHING_TO_PAY', 'There is nothing to pay: the visit costs $0 and there is no tip.'));
  if (byCard && due < CARD_MIN) throw stop(refuse('CARD_MINIMUM', `A card payment has to be at least ${dollars(CARD_MIN)}.`));
  return { card, due };
}

/**
 * A card try written as `charging` before Stripe is called, with what the
 * client agreed to: a signature at the desk or the tap on a pay link.
 */
export async function insertCardTry(c, { tenant, a, requestId, tipCents, card, due, actor, consent }) {
  const { rows: [p] } = await c.query(
    `INSERT INTO visit_payments (tenant_id, appointment_id, stylist_id, request_id, method, status, service_cents, tip_cents, lines,
                                 arrangement, card_pm_id, card_customer_id, card_brand, card_last4, authorized_by, authorized_by_name,
                                 consent_via, consent_text, consent_signature, consent_cents, consent_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'card', 'charging', $5::int, $6::int, $7::jsonb,
             $8::jsonb, $9::text, $10::text, $11::text, $12::text, $13::uuid, $14::text,
             $15::text, $16::text, $17::text, $18::int, now())
     RETURNING *`,
    [tenant.id, a.id, a.stylist_id, requestId, a.serviceCents, tipCents, JSON.stringify(a.bill), JSON.stringify(a.arrangement),
      card.pm, card.customer, card.brand, card.last4, actor.id, actor.name,
      consent.via, consentLine({ salon: tenant.name, totalCents: due, brand: card.brand, last4: card.last4 }), consent.signature ?? null, due]);
  return p;
}

/** Sends one try at the card, after its row is committed. */
async function charge(p) {
  let pi;
  try {
    pi = await chargePresent({
      customer: p.card_customer_id,
      paymentMethod: p.card_pm_id,
      amountCents: total(p),
      group: `booking_${p.appointment_id}`,
      metadata: { payment: p.id, booking: p.appointment_id, stylist: p.stylist_id, tenant: p.tenant_id },
      idempotencyKey: `visitpay-${p.id}`,
    });
  } catch (err) {
    if (approveRefusal(err)) {
      await notTaken(p.id, err.code, definiteRefusal(err) ? err.message : REFUSED_WORDS[err.status], err.paymentIntentId);
    } else {
      // It may have gone through: left charging, so nothing else can charge it.
      console.error('visit payment: no clear answer from Stripe', p.id, err.message);
      if (err instanceof StripeError) await keepIntent(p.id, err.paymentIntentId);
    }
    return;
  }
  await settleIntent(p.id, pi);
}

export const keepIntent = (id, pi) => pi && query(
  'UPDATE visit_payments SET payment_intent_id = COALESCE(payment_intent_id, $2::text) WHERE id = $1::uuid', [id, pi]);

const BANK_ASKS = "The card's bank wants the client to approve this payment. Nothing was taken. Send the client a link to approve it on their phone, or use another way to pay.";

/** Stripe said no. Only a payment still going is marked; its PaymentIntent is let go so it can never be paid later. */
export async function notTaken(paymentId, code, message, piId = null) {
  const bank = code === 'authentication_required';
  const { rows: [p] } = await query(
    `UPDATE visit_payments SET status = $2::text, error = $3::text, payment_intent_id = COALESCE(payment_intent_id, $4::text)
      WHERE id = $1::uuid AND status = 'charging' AND (payment_intent_id IS NULL OR $4::text IS NULL OR payment_intent_id = $4::text)
      RETURNING payment_intent_id`,
    [paymentId, bank ? 'requires_action' : 'failed', bank ? BANK_ASKS : message || 'The card was not charged.', piId]);
  if (!p) return 'already';
  await cancelOpenIntent(p.payment_intent_id);
  return bank ? 'requires_action' : 'failed';
}

/**
 * What a PaymentIntent of Stripe's own says about its payment, written once.
 * The charge's reply, the look-up and the webhook all come here. `wait` is
 * the webhook's: it reads the charge until Stripe says what it cost, and
 * throws (to be sent again) if Stripe cannot be read. A person at the desk
 * is told "paid" without that figure, which follows.
 */
export async function settleIntent(paymentId, pi, { wait = false } = {}) {
  if (pi?.status === 'requires_action') {
    // The client approving on their own phone is still with their bank: left
    // going, never cancelled under them, for as long as a link lasts.
    const { rows: [mine] } = await query(
      `SELECT 1 FROM visit_payments WHERE id = $1::uuid AND consent_via = 'link' AND status = 'charging'
          AND consent_at > now() - make_interval(mins => $2::int)`, [paymentId, LINK_MINUTES]);
    if (mine) { await keepIntent(paymentId, pi.id); return 'charging'; }
    return notTaken(paymentId, 'authentication_required', null, pi.id);
  }
  if (pi?.status === 'requires_payment_method' || pi?.status === 'canceled') {
    return notTaken(paymentId, pi.last_payment_error?.code, pi.last_payment_error?.message, pi.id);
  }
  if (pi?.status !== 'succeeded') {
    await keepIntent(paymentId, pi?.id);
    return 'charging';
  }
  const chargeId = typeof pi.latest_charge === 'string' ? pi.latest_charge : pi.latest_charge?.id || null;
  let ch = null;
  if (chargeId) {
    try {
      ch = wait ? await chargeWithItsFee(chargeId) : await getCharge(chargeId);
    } catch (err) {
      if (wait) throw err;
      console.error('visit payment: charge not read yet', paymentId, err.message);
    }
  }
  const out = await transaction(async (c) => {
    // The visit first, as a payment being started takes it: whether another
    // payment is live cannot change under this one.
    await c.query(
      'SELECT 1 FROM appointments WHERE id = (SELECT appointment_id FROM visit_payments WHERE id = $1::uuid) FOR NO KEY UPDATE', [paymentId]);
    const { rows: [p] } = await c.query('SELECT * FROM visit_payments WHERE id = $1::uuid FOR UPDATE', [paymentId]);
    if (!p || (p.payment_intent_id && p.payment_intent_id !== pi.id)) return { result: 'ignored' };
    const flag = async (error) => {
      await c.query(
        'UPDATE visit_payments SET error = $2::text, payment_intent_id = $3::text, charge_id = COALESCE(charge_id, $4::text) WHERE id = $1::uuid',
        [p.id, error, pi.id, chargeId]);
      return { result: error, alert: true };
    };
    if (pi.amount !== total(p) || pi.currency !== 'usd') return flag('charge_mismatch');
    const late = ['failed', 'requires_action'].includes(p.status);
    if (late && (await paymentsFor(p.appointment_id, c)).some((x) => x.id !== p.id && LIVE.includes(x.status))) return flag('paid_twice');
    const became = late || p.status === 'charging';
    const fee = ch?.balance_transaction?.fee;
    const { rows: [now] } = await c.query(
      `UPDATE visit_payments
          SET status = CASE WHEN $2::boolean THEN 'paid' ELSE status END, error = CASE WHEN $2::boolean THEN NULL ELSE error END,
              payment_intent_id = $3::text, charge_id = COALESCE(charge_id, $4::text),
              charged_at = COALESCE(charged_at, to_timestamp($5::bigint), now()),
              stripe_fee_cents = COALESCE(stripe_fee_cents, $6::int)
        WHERE id = $1::uuid RETURNING stripe_fee_cents`,
      [p.id, became, pi.id, chargeId, Number.isInteger(ch?.created) ? ch.created : null, Number.isInteger(fee) ? fee : null]);
    await recordShare(c, p.id);
    return { result: now.stripe_fee_cents == null ? 'fee_pending' : 'settled', became };
  });
  if (out.alert) await alertOdd(paymentId);
  if (out.became) await nowPaid(paymentId);
  return out.result;
}

/** Asks Stripe what became of a charge. Reads only: it can never charge. True when the payment may have changed. */
export async function lookUp(p) {
  if (!stripeReady()) return false;
  try {
    const pi = p.payment_intent_id ? await getPaymentIntent(p.payment_intent_id)
      : await findPaymentIntent({ customer: p.card_customer_id, since: new Date(p.authorized_at), payment: p.id });
    if (pi) { await settleIntent(p.id, pi); return true; }
  } catch (err) {
    console.error('visit payment: could not ask Stripe', p.id, err.message);
    return false;
  }
  if (Date.now() - new Date(p.authorized_at) < GIVE_UP_MS) return false;
  await query(
    `UPDATE visit_payments SET status = 'failed', error = 'The payment never reached Stripe, so nothing was taken.'
      WHERE id = $1::uuid AND status = 'charging' AND payment_intent_id IS NULL`, [p.id]);
  return true;
}

/** Asks about whatever is not finished: a charge still going, or a paid one whose cost is not known. */
async function catchUp(rows, { now = false } = {}) {
  let any = false;
  for (const p of rows) {
    if (!now && Date.now() - new Date(p.authorized_at) < LOOK_AFTER_MS) continue;
    if (p.status === 'charging' || (p.method === 'card' && p.status === 'paid' && p.stripe_fee_cents == null)) any = (await lookUp(p)) || any;
  }
  return any;
}

/** Opening Payroll asks too, about what is still settling in the person's chairs: a notice from Stripe can be missed. */
export async function catchUpChairs(user) {
  const { rows } = await query(
    `SELECT * FROM visit_payments
      WHERE tenant_id = $1::uuid AND stylist_id = ANY($2::uuid[]) AND method = 'card'
        AND status IN ('charging', 'paid') AND stripe_fee_cents IS NULL
      ORDER BY authorized_at LIMIT 10`,
    [user.tenant_id, await decidingChairIds({ query }, user)]);
  await catchUp(rows);
}

/** "Check": what became of the visit's payment, asked of Stripe now. */
export async function checkPayment(tenant, user, ref) {
  const a = await visitFor({ query }, tenant, ref);
  const rows = await paymentsFor(a.id);
  if (!rows.length) {
    if (!ticketCheckoutOn()) throw stop(refuse('CHECKOUT_OFF', 'Taking payment in the app is not switched on.'));
    throw new HttpError(404, 'This visit has no payment yet.');
  }
  await catchUp(rows, { now: true });
  return answer((rows.find((p) => LIVE.includes(p.status)) || rows[0]).id);
}

const PAID_BY = { cash: 'in cash', outside_card: 'by a card run outside the app' };

/** What follows a payment, once, whoever heard of it first. Never undoes it. */
async function nowPaid(paymentId) {
  const p = await paymentById(paymentId);
  await logVisit(p, { id: p.authorized_by, name: p.authorized_by_name }, 'visit_paid',
    `${dollars(total(p))} ${PAID_BY[p.method] || `by card ending ${p.card_last4}`}`);
  await receipt(p);
}

/**
 * The client's receipt, claimed first so it goes once: to the address on
 * their record, else the one typed for the booking. With neither, or a send
 * that is refused (logged as Failed on their Activity), the payment stands.
 */
async function receipt(p) {
  try {
    const { rows: [at] } = await query('SELECT ref FROM appointments WHERE id = $1::uuid', [p.appointment_id]);
    const tenant = await tenantById(p.tenant_id);
    const a = await visitFor({ query }, tenant, at.ref);
    const to = a.contact_email || a.guest_email;
    if (!to) return;
    const { rowCount } = await query(
      'UPDATE visit_payments SET receipt_claimed_at = now(), receipt_email = $2::text WHERE id = $1::uuid AND receipt_claimed_at IS NULL',
      [p.id, to]);
    if (!rowCount) return;
    const brand = p.card_brand ? p.card_brand[0].toUpperCase() + p.card_brand.slice(1) : 'Card';
    const out = await sendReceipt({
      to,
      appointmentId: a.id,
      contactId: a.contact_id,
      facts: {
        name: a.contact_name || a.guest_name,
        stylist: a.stylist_name,
        at: a.starts_at,
        lines: a.bill.map(({ name, priceCents }) => ({ name, priceCents })),
        serviceCents: p.service_cents,
        tipCents: p.tip_cents,
        paidWith: { cash: 'Cash', outside_card: 'Card' }[p.method] || `${brand} ending ${p.card_last4}`,
      },
    }, tenant);
    if (out.sent) await query('UPDATE visit_payments SET receipt_sent_at = now() WHERE id = $1::uuid', [p.id]);
  } catch (err) {
    console.error('receipt not sent', p.id, err.message);
  }
}

/** A line on the client's Admin activity. */
async function logVisit(p, user, field, words) {
  try {
    const { rows: [a] } = await query('SELECT contact_id FROM appointments WHERE id = $1::uuid', [p.appointment_id]);
    if (a?.contact_id) await logChanges(query, p.tenant_id, a.contact_id, user, [{ field, old: null, new: words }]);
  } catch (err) {
    console.error('visit payment not written on the activity', p.id, err.message);
  }
}
export const nowRefunded = (p, cents, user) => logVisit(p, user, 'visit_refunded', `${dollars(cents)} of ${dollars(total(p))}`);

/** Money Stripe took that this app cannot place: the salon's inbox is told, once. */
async function alertOdd(paymentId) {
  const { rows: [p] } = await query(
    'UPDATE visit_payments SET alerted_at = now() WHERE id = $1::uuid AND alerted_at IS NULL RETURNING *', [paymentId]);
  if (!p) return;
  console.error('visit payment needs a person', p.id, p.error);
  try {
    const { rows: [d] } = await query(
      `SELECT a.ref, COALESCE(NULLIF(c.name, ''), a.guest_name) AS client, s.name AS stylist
         FROM appointments a JOIN stylists s ON s.id = a.stylist_id LEFT JOIN contacts c ON c.id = a.contact_id
        WHERE a.id = $1::uuid`, [p.appointment_id]);
    await sendVisitPaymentAlert({ ...d, amountCents: total(p), why: ERRORS[p.error] }, (await tenantById(p.tenant_id)) || {});
  } catch (err) {
    console.error('visit payment alert not sent', p.id, err.message);
    await query('UPDATE visit_payments SET alerted_at = NULL WHERE id = $1::uuid', [p.id]).catch(() => {});
  }
}

// ── Refunds ──────────────────────────────────────────────────────────────

/** Books refunds that have been made, `refunded` in all. The caller holds the payment's lock. Returns what was new. */
export async function bookRefund(c, p, refunded) {
  const all = Math.min(refunded, total(p));
  await c.query(
    `UPDATE visit_payments SET refunded_cents = $2::int, refund_target_cents = NULL,
            status = CASE WHEN status = 'paid' AND $2::int >= service_cents + tip_cents THEN 'refunded' ELSE status END
      WHERE id = $1::uuid`, [p.id, all]);
  await recordShare(c, p.id, 'refund');
  return all - p.refunded_cents;
}

/**
 * Refunds part or all of a payment: the owner and admins only, as for a fee
 * (refundFee in settlement.js, whose pattern this is), and only by approving
 * the request for it (refund-requests.js): no endpoint calls this itself. `expectedRefundedCents`
 * is what the screen showed as already refunded, so a second press is refused
 * rather than made twice; with an answer lost, the next press asks Stripe
 * what it has refunded before anything else. Cash and outside cards are given
 * back by hand, and this records it.
 */
export async function refundVisit(tenant, user, ref, { payment, amountCents, expectedRefundedCents }) {
  if (!seesAll(user)) throw new HttpError(403, 'Only the salon owner or an admin can refund a payment.');
  if (!UUID.test(String(payment || ''))) throw new HttpError(404, 'No such payment.');
  if (!Number.isInteger(amountCents) || amountCents <= 0) throw new HttpError(400, 'Enter how much to refund, more than zero.');
  if (!Number.isInteger(expectedRefundedCents) || expectedRefundedCents < 0) {
    throw new HttpError(400, 'Say how much was already refunded when the amount was chosen.');
  }
  const out = await transaction(async (c) => {
    const { rows: [p] } = await c.query(
      `SELECT p.* FROM visit_payments p JOIN appointments a ON a.id = p.appointment_id
        WHERE p.id = $1::uuid AND p.tenant_id = $2::uuid AND a.ref = $3::text FOR UPDATE OF p`, [payment, tenant.id, ref]);
    if (!p) throw new HttpError(404, 'No such payment.');
    if (!['paid', 'refunded'].includes(p.status) || (p.method === 'card' && !p.charge_id)) {
      throw new HttpError(409, p.status === 'disputed' ? LIVE_WHY.disputed.message : 'Only a paid visit can be refunded.', 'PAYMENT_STATE');
    }
    if (p.refunded_cents !== expectedRefundedCents) {
      throw new HttpError(409,
        `${dollars(p.refunded_cents)} of this payment is now refunded, not ${dollars(expectedRefundedCents)}. Nothing more was refunded. Check the amount and try again.`,
        'REFUND_CHANGED');
    }
    const left = total(p) - p.refunded_cents;
    const after = p.refunded_cents + amountCents;
    const withinReason = () => {
      if (amountCents > left) throw new HttpError(400, `At most ${dollars(left)} of this payment can still be refunded.`);
    };
    if (p.method !== 'card') {
      withinReason();
      return { p, back: await bookRefund(c, p, after) };
    }
    let ch;
    try {
      ch = await getCharge(p.charge_id);
    } catch (err) {
      console.error('visit refund: could not read the charge', p.id, err.message);
      throw new HttpError(502, 'Could not check this payment with Stripe. Nothing was refunded; try again.');
    }
    const atStripe = Number.isInteger(ch?.amount_refunded) ? ch.amount_refunded : 0;
    if (atStripe > p.refunded_cents) return { p, already: true, back: await bookRefund(c, p, atStripe) };
    withinReason();
    const remember = () => c.query('UPDATE visit_payments SET refund_target_cents = $2::int WHERE id = $1::uuid', [p.id, after]);
    try {
      await refundCharge({ charge: p.charge_id, amountCents, idempotencyKey: `visitpay-${p.id}-refund-${after}` });
    } catch (err) {
      if (err instanceof StripeError && ([400, 402, 404].includes(err.status) || err.code === 'not_configured')) {
        throw new HttpError(409, `Stripe did not make the refund: ${err.message}`, 'REFUND_REFUSED');
      }
      console.error('visit refund: no clear answer from Stripe', p.id, err.message);
      await remember();
      return { p, lost: true };
    }
    // Booked whole or not at all; what this cannot book, charge.refunded does.
    await c.query('SAVEPOINT booking');
    try {
      return { p, back: await bookRefund(c, p, after) };
    } catch (err) {
      await c.query('ROLLBACK TO SAVEPOINT booking');
      console.error('visit refund made but not booked', p.id, err.message);
      await remember();
      return { p, unbooked: true };
    }
  });
  if (out.back > 0) await nowRefunded(out.p, out.back, user);
  if (out.already) throw new HttpError(409, 'That refund already went through.', 'REFUND_DONE');
  if (out.lost) {
    throw new HttpError(502, 'Stripe did not answer. Try again in a moment: the app checks with Stripe first, so the client is never refunded twice.');
  }
  if (out.unbooked) throw new HttpError(502, 'The refund went through. It will show here when Stripe confirms it.');
  return { ...await answer(out.p.id), ok: true };
}

/** A paid ticket stays as it was paid for. The database refuses it too (071); this says so before anything else does. */
export async function assertUnpaid(c, appointmentId) {
  if ((await paymentsFor(appointmentId, c)).some((p) => LIVE.includes(p.status))) {
    throw new HttpError(409, 'This visit has been paid for, so its ticket cannot be changed unless the payment is refunded.', 'PAID_VISIT');
  }
}

/**
 * Before a visit is deleted: a payment on it, or one there has been, stops
 * it (the money stays on record). Tries that never took anything go with it.
 */
export async function clearForDelete(c, appointmentId) {
  const rows = await paymentsFor(appointmentId, c);
  if (rows.some((p) => LIVE.includes(p.status))) {
    throw new HttpError(409, 'This visit has been paid for, so it cannot be deleted unless the payment is refunded.', 'PAID_VISIT');
  }
  if (rows.some((p) => p.charge_id || ['refunded', 'dispute_lost'].includes(p.status))) {
    throw new HttpError(409, 'This visit had a payment, so it stays on record. Cancel it instead.', 'HAS_PAYMENT');
  }
  if (rows.length) await c.query('DELETE FROM visit_payments WHERE appointment_id = $1::uuid', [appointmentId]);
}
