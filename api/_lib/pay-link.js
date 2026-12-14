/**
 * The link a client approves on their own phone (item 3, part 2,
 * 2026-12-14). When a saved card at Checkout meets a bank that wants the
 * cardholder to confirm (3-D Secure), the desk cannot do it for them; the
 * desk sends this link instead, and the client approves the same total with
 * the same card where their bank can ask them.
 *
 *   - Sending charges nothing. It is a `pay_links` row, good for thirty
 *     minutes (LINK_MINUTES), sent to where the card was saved, else the
 *     booking's own email or consented phone (card-codes.js). The desk never
 *     sees the link: it carries the booking's manage token.
 *   - Approve makes the payment, its request id the link's own id, so a
 *     second tap is the same payment. The tap is the client's consent:
 *     `consent_via = 'link'`, the words, the amount and the time, kept on the
 *     try as a signature's are.
 *   - The charge is made with the client present (chargeWithClient): a bank
 *     check leaves it waiting for Stripe.js on the client's page, and
 *     settleIntent (visit-pay.js) does not give up on it for thirty minutes.
 *   - Everything a payment is refused for at the desk refuses the link too
 *     (checkTry), at sending and again at approving.
 */
import { bookingAddress, cardDestination, withoutLinks } from './card-codes.js';
import { logClientText } from './client-texts.js';
import { shopFrom } from './config.js';
import { query, transaction } from './db.js';
import { manageUrl, sendPayLinkEmail } from './email.js';
import { REFUSED_WORDS, UUID, approveRefusal, definiteRefusal } from './fees.js';
import { HttpError } from './http.js';
import { StripeError, chargeWithClient, getPaymentIntent, publishableKey } from './stripe.js';
import { sendText } from './twilio.js';
import {
  LINK_MINUTES, checkTry, consentLine, insertCardTry, keepIntent, lookUp, notTaken, settleIntent, visitFor,
} from './visit-pay.js';

const dollars = (cents) => `$${(cents / 100).toFixed(2)}`;
const iso = (t) => (t ? new Date(t).toISOString() : null);
const gone = () => new HttpError(404, 'We could not find that payment link.');

const linkView = (l) => ({ id: l.id, expiresAt: iso(l.expires_at), sentTo: l.sent_to, totalCents: l.total_cents });

/** The link still waiting on a visit, for Checkout to show, or null. */
export async function openLinkFor(tenant, ref) {
  const { rows: [l] } = await query(
    `SELECT l.* FROM pay_links l JOIN appointments a ON a.id = l.appointment_id
      WHERE a.tenant_id = $1::uuid AND a.ref = $2::text
        AND l.cancelled_at IS NULL AND l.payment_id IS NULL AND l.expires_at > now()
      ORDER BY l.created_at DESC LIMIT 1`, [tenant.id, ref]);
  return l ? linkView(l) : null;
}

/** "Send the client a link to approve": the card and total the client was shown, as for a payment. */
export async function sendPayLink(tenant, user, ref, body, { text = sendText } = {}) {
  const { tipCents, totalCents } = body;
  if (body.authorized !== true) {
    throw new HttpError(400, "Show the client the total and the card's last 4 digits and get their yes first.", 'NOT_AUTHORIZED');
  }
  if (!Number.isInteger(tipCents) || tipCents < 0) throw new HttpError(400, 'That tip is not an amount.');
  if (!Number.isInteger(totalCents) || totalCents < 0) throw new HttpError(400, 'Send the total the client was shown.');

  const made = await transaction(async (c) => {
    const a = await visitFor(c, tenant, ref, { lock: true });
    const { card, due } = await checkTry(c, tenant, a, { byCard: true, card: body.card, last4: body.last4, tipCents, totalCents });
    const { rows: [b] } = await c.query(
      'SELECT id, ref, manage_token, contact_id, guest_name, guest_email, guest_phone FROM appointments WHERE id = $1::uuid', [a.id]);
    // Approving money goes to whoever saved the card, as its code does; a
    // card saved for this or the next visit, to the booking's own address.
    const to = (card.card === 'client' ? await cardDestination(c, tenant.id, a.contact_id) : null)
      || await bookingAddress(c, tenant.id, b);
    if (!to) {
      throw new HttpError(409, 'There is no email, or phone that agreed to texts, to send the link to.', 'NO_WAY_TO_REACH');
    }
    await c.query(
      `UPDATE pay_links SET cancelled_at = now()
        WHERE appointment_id = $1::uuid AND cancelled_at IS NULL AND payment_id IS NULL`, [a.id]);
    const { rows: [l] } = await c.query(
      `INSERT INTO pay_links (tenant_id, appointment_id, card, last4, tip_cents, total_cents, sent_by, sent_by_name, sent_to, expires_at)
       VALUES ($1::uuid, $2::uuid, $3::text, $4::text, $5::int, $6::int, $7::uuid, $8::text, $9::text,
               now() + make_interval(mins => $10::int))
       RETURNING *`,
      [tenant.id, a.id, card.card, card.last4, tipCents, due, user.id, user.name || user.email, to.channel, LINK_MINUTES]);
    return { l, b, to, card, a };
  });

  // Sent after the commit, so a slow provider holds no lock.
  const { l, b, to, card, a } = made;
  const url = `${manageUrl({ site: shopFrom(tenant).site }, b.ref, b.manage_token)}&approve=${l.id}`;
  const words = consentLine({ salon: tenant.name, totalCents: l.total_cents, brand: card.brand, last4: card.last4 });
  try {
    if (to.channel === 'email') {
      const sent = await sendPayLinkEmail({
        to: to.to, name: to.name || b.guest_name, url, total: dollars(l.total_cents), last4: card.last4, words,
      }, tenant);
      if (!sent?.sent) throw new Error('no email provider');
    } else {
      const msg = `${tenant.name}: please approve your payment of ${dollars(l.total_cents)} with your card ending ${card.last4}: ${url} `
        + 'Reply STOP to opt out.';
      await text({ to: `+1${to.to}`, from: to.from, body: msg });
      await logClientText({ query }, {
        tenantId: tenant.id, contactId: a.contact_id, direction: 'out', kind: 'pay_link', phone: to.to, body: withoutLinks(msg, [url]),
      });
    }
  } catch (err) {
    console.error('pay link not sent for', b.ref, to.channel, err.message);
    await query('UPDATE pay_links SET cancelled_at = now() WHERE id = $1::uuid', [l.id]);
    throw new HttpError(502, 'The link could not be sent. Try again, or take payment another way.', 'LINK_NOT_SENT');
  }
  return { link: linkView(l) };
}

/** The desk takes a link back before the client uses it. */
export async function cancelPayLink(tenant, user, ref, body) {
  if (!UUID.test(String(body.link || ''))) throw new HttpError(400, 'Which link?');
  await query(
    `UPDATE pay_links l SET cancelled_at = now()
       FROM appointments a
      WHERE l.id = $1::uuid AND a.id = l.appointment_id AND a.tenant_id = $2::uuid AND a.ref = $3::text
        AND l.payment_id IS NULL AND l.cancelled_at IS NULL`, [body.link, tenant.id, ref]);
  return { link: null };
}

/** The link, found only through its own booking (the guest's ref and token, already checked). */
async function linkOf(db, appt, id, { lock = false } = {}) {
  if (!UUID.test(String(id || ''))) throw gone();
  const { rows: [l] } = await db.query(
    `SELECT * FROM pay_links WHERE id = $1::uuid AND appointment_id = $2::uuid AND tenant_id = $3::uuid ${lock ? 'FOR UPDATE' : ''}`,
    [id, appt.id, appt.tenant_id]);
  if (!l) throw gone();
  return l;
}

const paymentOf = async (id) => (await query('SELECT * FROM visit_payments WHERE id = $1::uuid', [id])).rows[0];

/** Where a link stands, for the client's page. */
async function stateOf(l) {
  if (l.payment_id) {
    const p = await paymentOf(l.payment_id);
    if (['paid', 'refunded', 'disputed', 'dispute_lost'].includes(p.status)) return { state: 'paid' };
    if (p.status === 'charging') return { state: 'processing', p };
    return { state: 'failed', message: p.error || 'The card was not charged.' };
  }
  if (l.cancelled_at) return { state: 'cancelled' };
  if (new Date(l.expires_at) <= new Date()) return { state: 'expired' };
  return { state: 'open' };
}

/** What a charge still going needs from the client: their bank's check, or nothing yet. */
async function waiting(p) {
  if (p.payment_intent_id) {
    const pi = await getPaymentIntent(p.payment_intent_id).catch(() => null);
    if (pi?.status === 'requires_action' && pi.client_secret) {
      return { state: 'confirm', clientSecret: pi.client_secret, publishableKey: publishableKey() };
    }
  }
  return { state: 'processing' };
}

async function answerFor(l) {
  const s = await stateOf(l);
  if (s.state !== 'processing') return { state: s.state, ...(s.message ? { message: s.message } : {}) };
  return waiting(s.p);
}

/** GET /api/appointment?ref=&t=&approve=: what the client is asked to approve. */
export async function payLinkView(tenant, appt, id) {
  const l = await linkOf({ query }, appt, id);
  const a = await visitFor({ query }, tenant, appt.ref);
  const brand = a.cards.find((c) => c.card === l.card && c.last4 === l.last4)?.brand || '';
  return {
    approve: {
      id: l.id,
      state: (await stateOf(l)).state,
      salon: tenant.name,
      totalCents: l.total_cents,
      brand,
      last4: l.last4,
      expiresAt: iso(l.expires_at),
      words: consentLine({ salon: tenant.name, totalCents: l.total_cents, brand, last4: l.last4 }),
    },
  };
}

/** POST approve-pay: the client's tap. Pays once, whatever is tapped again. */
export async function approvePay(tenant, appt, id) {
  const started = await transaction(async (c) => {
    const l = await linkOf(c, appt, id, { lock: true });
    if (l.payment_id) return { again: l };
    if (l.cancelled_at) throw new HttpError(410, 'The salon cancelled this link. Please ask them for a new one.', 'LINK_CANCELLED');
    if (new Date(l.expires_at) <= new Date()) {
      throw new HttpError(410, 'This link has run out. Please ask the salon for a new one.', 'LINK_EXPIRED');
    }
    const a = await visitFor(c, tenant, appt.ref, { lock: true });
    const { card, due } = await checkTry(c, tenant, a, {
      byCard: true, card: l.card, last4: l.last4, tipCents: l.tip_cents, totalCents: l.total_cents,
    });
    const p = await insertCardTry(c, {
      tenant, a, requestId: l.id, tipCents: l.tip_cents, card, due,
      actor: { id: l.sent_by, name: l.sent_by_name }, consent: { via: 'link' },
    });
    await c.query('UPDATE pay_links SET payment_id = $2::uuid WHERE id = $1::uuid', [l.id, p.id]);
    return { p, l };
  });
  if (started.again) return answerFor(started.again);

  const { p, l } = started;
  let pi;
  try {
    pi = await chargeWithClient({
      customer: p.card_customer_id,
      paymentMethod: p.card_pm_id,
      amountCents: p.service_cents + p.tip_cents,
      group: `booking_${p.appointment_id}`,
      metadata: { payment: p.id, booking: p.appointment_id, stylist: p.stylist_id, tenant: p.tenant_id },
      idempotencyKey: `visitpay-${p.id}`,
    });
  } catch (err) {
    if (approveRefusal(err)) {
      await notTaken(p.id, err.code, definiteRefusal(err) ? err.message : REFUSED_WORDS[err.status], err.paymentIntentId);
    } else {
      console.error('pay link: no clear answer from Stripe', p.id, err.message);
      if (err instanceof StripeError) await keepIntent(p.id, err.paymentIntentId);
    }
    return answerFor({ ...l, payment_id: p.id });
  }
  await settleIntent(p.id, pi);
  if (pi?.status === 'requires_action' && pi.client_secret) {
    return { state: 'confirm', clientSecret: pi.client_secret, publishableKey: publishableKey() };
  }
  return answerFor({ ...l, payment_id: p.id });
}

/** POST approve-check: after the client's bank check, what Stripe now says. */
export async function approveCheck(tenant, appt, id) {
  const l = await linkOf({ query }, appt, id);
  if (l.payment_id) {
    const p = await paymentOf(l.payment_id);
    if (p.status === 'charging') await lookUp(p);
  }
  return answerFor(l);
}
