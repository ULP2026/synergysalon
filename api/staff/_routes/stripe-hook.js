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
 * Each event is acted on once: its id goes into stripe_events first, and a
 * repeat (Stripe retries until it gets a 2xx) answers 200 and does nothing.
 * If acting on it fails, the row is taken out again and the answer is a 500,
 * so Stripe's retry gets a fresh attempt.
 *
 * In Stripe: Developers, Webhooks, add this address with the events
 * checkout.session.completed, setup_intent.succeeded,
 * payment_intent.payment_failed, payment_intent.requires_action,
 * payment_intent.succeeded, charge.refunded, charge.dispute.created,
 * charge.dispute.closed, account.updated, transfer.created and
 * transfer.reversed.
 */
import { confirmCheckoutSession, confirmSetupIntent } from '../../_lib/card-hold.js';
import { pool } from '../../_lib/db.js';
import { json } from '../../_lib/http.js';
import { onDispute, onRefund, settleFee } from '../../_lib/settlement.js';
import { verifyWebhook } from '../../_lib/stripe.js';
import { tenantById } from '../../_lib/tenant.js';

/** The body as received: the stream first, else what the platform already holds as text or bytes. */
async function rawBody(req) {
  const chunks = [];
  if (typeof req[Symbol.asyncIterator] === 'function' && !req.readableEnded) {
    for await (const chunk of req) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  if (chunks.length) return Buffer.concat(chunks);
  // Only now, with the stream empty, is req.body looked at. A parsed object
  // cannot be checked against the signature, so it counts as no body.
  let held;
  try { held = req.body; } catch { return null; }
  if (Buffer.isBuffer(held) || typeof held === 'string') return held;
  return null;
}

/** The salon a session or SetupIntent belongs to, by the metadata the app gave it. */
const salonOf = (obj) => tenantById(obj?.metadata?.tenant_id);

/**
 * A fee's PaymentIntent that failed or needs the client to authenticate,
 * marked on its fee as the synchronous charge marks it. Only a fee still
 * being charged moves, so a late event cannot undo a fee that succeeded.
 * The alert to the salon is the fee-charging step's, not this one's.
 */
async function markFee(db, pi, status) {
  if (!pi?.id) return 'ignored';
  const error = pi.last_payment_error?.message || pi.last_payment_error?.code || null;
  const { rowCount } = await db.query(
    `UPDATE fee_charges SET status = $2::text, error = COALESCE($3::text, error)
      WHERE payment_intent_id = $1::text AND status IN ('charging', 'failed', 'requires_action')`,
    [pi.id, status, error],
  );
  return rowCount ? status : 'ignored';
}

async function dispatch(db, event) {
  const obj = event.data?.object;
  switch (event.type) {
    case 'checkout.session.completed': {
      if (obj?.mode !== 'setup') return 'ignored';
      const tenant = await salonOf(obj);
      return tenant ? confirmCheckoutSession(db, tenant, obj.id) : 'ignored';
    }
    case 'setup_intent.succeeded': {
      const tenant = await salonOf(obj);
      return tenant ? confirmSetupIntent(db, tenant, obj.id) : 'ignored';
    }
    case 'payment_intent.payment_failed':
      return markFee(db, obj, 'failed');
    case 'payment_intent.requires_action':
      return markFee(db, obj, 'requires_action');
    case 'payment_intent.succeeded':
      await settleFee(db, obj);
      return 'settled';
    case 'charge.refunded':
      await onRefund(db, obj);
      return 'refund';
    case 'charge.dispute.created':
    case 'charge.dispute.closed':
      await onDispute(db, obj);
      return 'dispute';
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

  const raw = await rawBody(req);
  let event;
  try {
    if (raw === null) throw new Error('no raw body');
    event = verifyWebhook(raw, req.headers?.['stripe-signature'], secret, Math.floor(Date.now() / 1000));
  } catch (err) {
    console.warn('stripe webhook refused', err.message);
    return json(res, 400, { error: 'Signature not accepted.' });
  }
  if (!event?.id || typeof event.id !== 'string') return json(res, 400, { error: 'Not a Stripe event.' });

  const db = pool();
  const { rows } = await db.query(
    'INSERT INTO stripe_events (id, type) VALUES ($1::text, $2::text) ON CONFLICT DO NOTHING RETURNING id',
    [event.id, String(event.type || '')],
  );
  if (!rows.length) return json(res, 200, { received: true, duplicate: true });

  try {
    const result = await dispatch(db, event);
    return json(res, 200, { received: true, result });
  } catch (err) {
    console.error('stripe webhook failed', event.type, event.id, err.message);
    await db.query('DELETE FROM stripe_events WHERE id = $1::text', [event.id])
      .catch((e) => console.error('stripe event not released for retry', event.id, e.message));
    return json(res, 500, { error: 'Could not handle that event yet.' });
  }
}
