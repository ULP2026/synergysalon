/**
 * /api/staff/stripe-hook: Stripe's webhook for card on file. Under /api/staff
 * only because the project is at Vercel's twelve-function limit and this
 * router is one function; nothing here uses a staff session.
 *
 * Trusted only once its signature checks out against STRIPE_WEBHOOK_SECRET,
 * which needs the body exactly as Stripe sent it: the raw stream is read
 * before anything touches `req.body`, because on Vercel reading that parses
 * the body, and a re-serialised body never matches the signature. Even then
 * the card is read from Stripe itself (confirmCheckoutSession), not from the
 * event.
 *
 * The platform may have read the stream already and kept only the parsed
 * JSON, and then there are no bytes to check a signature against. Such a
 * body is never acted on: only its event id is taken from it, the event is
 * read back from Stripe with the platform's key (getEvent), and Stripe's copy
 * is what is dispatched. Anybody can post an id, but only Stripe can say what
 * the event behind it is. An id that does not look like one, or that Stripe
 * does not know, is refused and not recorded.
 *
 * Each event is acted on once: its id goes into stripe_events first, and a
 * repeat (Stripe retries until it gets a 2xx) answers 200 and does nothing.
 * It counts as handled only once processed_at is set, after it was acted on.
 * A row still without it five minutes on is a run the platform killed part
 * way (a timeout, a redeploy), and the next resend of that event claims it
 * and runs it again; every handler is safe twice. Younger, it may still be
 * running, and the resend is a duplicate. If acting on it fails, the row is
 * taken out again and the answer is a 500, so Stripe's retry gets a fresh
 * attempt.
 *
 * A card being saved (checkout.session.completed, setup_intent.succeeded)
 * is acted on only while card fees are on (cardFeesOn): off, it is answered
 * 503 and not recorded, so Stripe sends it again once they are back on
 * rather than the guest's card being dropped. Money that moved (a fee paid,
 * refunded or disputed) is always booked.
 *
 * In Stripe: Developers, Webhooks, add this address with the events
 * checkout.session.completed, setup_intent.succeeded,
 * payment_intent.payment_failed, payment_intent.requires_action,
 * payment_intent.succeeded, charge.updated, charge.refunded,
 * charge.dispute.created, charge.dispute.closed, account.updated,
 * transfer.created and transfer.reversed. charge.updated is what settles a
 * fee whose charge Stripe had not yet priced when it said it succeeded.
 */
import { confirmCheckoutSession, confirmSetupIntent } from '../../_lib/card-hold.js';
import { isClientCard, onClientCard } from '../../_lib/client-card.js';
import { pool } from '../../_lib/db.js';
import { alertFeeFailed, feeForIntent } from '../../_lib/fees.js';
import { json } from '../../_lib/http.js';
import { onDispute, onRefund, settleFee, settleFromCharge } from '../../_lib/settlement.js';
import { StripeError, cardFeesOn, getEvent, verifyWebhook } from '../../_lib/stripe.js';
import { tenantById } from '../../_lib/tenant.js';
import { onVisitPaymentEvent } from '../../_lib/visit-pay-events.js';

/**
 * The body as received: `{ raw }` from the stream, else from what the
 * platform already holds as text or bytes; `{ parsed }` when all that is left
 * is an object somebody else parsed, which cannot be checked.
 */
async function readBody(req) {
  const chunks = [];
  if (typeof req[Symbol.asyncIterator] === 'function' && !req.readableEnded) {
    for await (const chunk of req) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  if (chunks.length) return { raw: Buffer.concat(chunks) };
  // Only now, with the stream empty, is req.body looked at.
  let held;
  try { held = req.body; } catch { return { parsed: null }; }
  if (Buffer.isBuffer(held) || typeof held === 'string') return { raw: held };
  return { parsed: held && typeof held === 'object' ? held : null };
}

const EVENT_ID = /^evt_[A-Za-z0-9_]{1,255}$/;
// An event claimed this long ago and never marked done was a run that died.
const STALE_MIN = 5;
const CARD_SAVES = ['checkout.session.completed', 'setup_intent.succeeded'];

/** Stripe's own copy of the event a parsed body names, or null when there is none to trust. */
async function eventFromStripe(parsed) {
  const id = parsed?.id;
  if (typeof id !== 'string' || !EVENT_ID.test(id)) return { refused: 'no event id' };
  try {
    const event = await getEvent(id);
    if (event?.id !== id) return { refused: 'Stripe returned another event' };
    return { event };
  } catch (err) {
    if (err instanceof StripeError && err.status === 404) return { refused: 'no such event' };
    // Stripe unreachable or refusing the key: not the sender's fault, and a
    // 5xx makes Stripe send it again later.
    return { unavailable: err.message };
  }
}

/** The salon a session or SetupIntent belongs to, by the metadata the app gave it. */
const salonOf = (obj) => tenantById(obj?.metadata?.tenant_id);

/**
 * A fee's PaymentIntent that failed or needs the client to authenticate,
 * marked on its fee as the synchronous charge marks it. Only a fee still
 * being charged moves, so a late event cannot undo a fee that succeeded.
 *
 * The salon is then alerted through the same alertFeeFailed as the approve's
 * own reply: whichever of the two hears of the failure first sends the one
 * email for that attempt, and the other finds it already claimed. It never
 * throws, so a mail that cannot go does not make Stripe resend the event.
 *
 * The PaymentIntent's id is on the fee only once the approve's reply came
 * back. When it never did (a timeout, a dropped connection, a 5xx after
 * Stripe made the charge) or has not yet (the event beat the reply), the fee
 * is found by the metadata the approve gave the charge instead: its id and
 * its attempt, still charging, in the same salon, and not already holding
 * another PaymentIntent. The attempt is what keeps a late event from an
 * earlier attempt off the one now being charged. settleFee finds a fee for
 * payment_intent.succeeded through the same feeForIntent.
 */
async function markFee(db, pi, status) {
  const fee = await feeForIntent(db, pi);
  if (!fee) return 'ignored';
  const error = pi.last_payment_error?.message || pi.last_payment_error?.code || null;
  // Only while it is still being charged or was refused: a late failure
  // must not undo a fee that has since succeeded.
  const { rows } = await db.query(
    `UPDATE fee_charges SET status = $2::text, error = COALESCE($3::text, error)
      WHERE id = $1::uuid AND payment_intent_id = $4::text AND status IN ('charging', 'failed', 'requires_action')
      RETURNING id`,
    [fee.id, status, error, pi.id],
  );
  if (!rows.length) return 'ignored';
  await alertFeeFailed(rows[0].id);
  return status;
}

async function dispatch(db, event) {
  const obj = event.data?.object;
  // A payment taken at checkout, or null: then it is a no-show fee's, or nobody's.
  const visit = await onVisitPaymentEvent(event.type, obj);
  if (visit) return visit;
  switch (event.type) {
    case 'checkout.session.completed': {
      if (obj?.mode !== 'setup') return 'ignored';
      const tenant = await salonOf(obj);
      if (tenant && isClientCard(obj)) return onClientCard(tenant, event.type, obj);
      return tenant ? confirmCheckoutSession(db, tenant, obj.id) : 'ignored';
    }
    case 'setup_intent.succeeded': {
      const tenant = await salonOf(obj);
      if (tenant && isClientCard(obj)) return onClientCard(tenant, event.type, obj);
      return tenant ? confirmSetupIntent(db, tenant, obj.id) : 'ignored';
    }
    // A bank that wants the client to approve an off-session charge fails it
    // with authentication_required: that is Needs the client's bank, as the
    // approve's own reply reads it (fees.js), not a plain Failed carrying
    // Stripe's developer wording.
    case 'payment_intent.payment_failed':
      return markFee(db, obj, obj?.last_payment_error?.code === 'authentication_required' ? 'requires_action' : 'failed');
    case 'payment_intent.requires_action':
      return markFee(db, obj, 'requires_action');
    // Each says what it did (settled, ignored, already, ...), for the log
    // and the tests; a throw is a 500 and Stripe's retry.
    case 'payment_intent.succeeded':
      return settleFee(db, obj);
    case 'charge.updated':
      return settleFromCharge(db, obj);
    case 'charge.refunded':
      return onRefund(db, obj);
    case 'charge.dispute.created':
    case 'charge.dispute.closed':
      return onDispute(db, obj, event.type);
    default:
      // account.updated, transfer.created, transfer.reversed and anything
      // else: kept in stripe_events, nothing more yet.
      return 'recorded';
  }
}

export default async function stripeHook(req, res) {
  if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' });
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) return json(res, 503, { error: 'Stripe webhooks are not set up on this site yet.' });

  const body = await readBody(req);
  let event;
  if (body.raw !== undefined) {
    // The bytes as Stripe sent them: the signature decides, and a body that
    // fails it is refused, never looked up instead.
    try {
      event = verifyWebhook(body.raw, req.headers?.['stripe-signature'], secret, Math.floor(Date.now() / 1000));
    } catch (err) {
      console.warn('stripe webhook refused', err.message);
      return json(res, 400, { error: 'Signature not accepted.' });
    }
  } else {
    // No bytes to check: the posted object is not trusted for anything but
    // its id (see the top of this file).
    const got = await eventFromStripe(body.parsed);
    if (got.unavailable) {
      console.error('stripe webhook: could not read the event back from Stripe', got.unavailable);
      return json(res, 503, { error: 'Could not check that event with Stripe yet.' });
    }
    if (got.refused) {
      console.warn('stripe webhook refused', got.refused);
      return json(res, 400, { error: 'Not a Stripe event.' });
    }
    event = got.event;
  }
  if (!event?.id || typeof event.id !== 'string') return json(res, 400, { error: 'Not a Stripe event.' });

  if (CARD_SAVES.includes(event.type) && !cardFeesOn()) {
    return json(res, 503, { error: 'Card charges are switched off on this site.' });
  }

  const db = pool();
  // A new event, or one claimed again because its earlier run never said it
  // finished and has had long enough to (received_at is the claim's time).
  const { rows } = await db.query(
    `INSERT INTO stripe_events (id, type) VALUES ($1::text, $2::text)
     ON CONFLICT (id) DO UPDATE SET received_at = now()
       WHERE stripe_events.processed_at IS NULL
         AND stripe_events.received_at < now() - make_interval(mins => $3::int)
     RETURNING id`,
    [event.id, String(event.type || ''), STALE_MIN],
  );
  if (!rows.length) return json(res, 200, { received: true, duplicate: true });

  try {
    const result = await dispatch(db, event);
    await db.query('UPDATE stripe_events SET processed_at = now() WHERE id = $1::text', [event.id])
      // Not marked: the next resend after five minutes runs it again, which is safe.
      .catch((e) => console.error('stripe event not marked processed', event.id, e.message));
    return json(res, 200, { received: true, result });
  } catch (err) {
    console.error('stripe webhook failed', event.type, event.id, err.message);
    await db.query('DELETE FROM stripe_events WHERE id = $1::text', [event.id])
      .catch((e) => console.error('stripe event not released for retry', event.id, e.message));
    return json(res, 500, { error: 'Could not handle that event yet.' });
  }
}
