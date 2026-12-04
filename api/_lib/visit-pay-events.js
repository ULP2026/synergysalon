/**
 * Stripe's webhook for payments taken at checkout (visit-pay.js). The hook
 * asks here first: null means the event is not about one of these payments,
 * and it goes on to the no-show fees exactly as before.
 *
 * Every event is safe twice and in any order: what it says is compared with
 * what is written, under the payment's lock, and only the difference is
 * booked. TICKET_CHECKOUT is not asked: money that moved is always booked.
 */
import { hasColumn, query, transaction } from './db.js';
import { UUID } from './fees.js';
import { disputeCost, salonOf } from './settlement.js';
import { getDispute, getPaymentIntent } from './stripe.js';
import { recordDisputeFee, recordShare } from './visit-money.js';
import { bookRefund, nowRefunded, settleIntent } from './visit-pay.js';

const idOf = (x) => (typeof x === 'string' ? x : x?.id || null);
const MONEY_HERE = ['paid', 'refunded', 'disputed', 'dispute_lost'];
const CLOSED = ['won', 'lost', 'warning_closed'];

/**
 * The payment an event is about: by the ids kept from Stripe's reply, or,
 * when that reply never came, by the metadata the app put on the charge,
 * while the payment holds no other PaymentIntent.
 */
async function paymentOf(obj) {
  const pi = obj?.object === 'payment_intent' ? obj.id : idOf(obj?.payment_intent);
  const charge = obj?.object === 'charge' ? obj.id : idOf(obj?.charge);
  const { rows: [known] } = await query(
    'SELECT * FROM visit_payments WHERE payment_intent_id = $1::text OR charge_id = $2::text LIMIT 1', [pi, charge]);
  if (known) return known;
  const { payment, tenant } = obj?.metadata || {};
  if (!pi || !UUID.test(String(payment || '')) || !UUID.test(String(tenant || ''))) return null;
  return (await query(
    'SELECT * FROM visit_payments WHERE id = $1::uuid AND tenant_id = $2::uuid AND payment_intent_id IS NULL', [payment, tenant])).rows[0] || null;
}

export async function onVisitPaymentEvent(type, obj) {
  if (!HANDLERS[type] || !obj?.id || !await hasColumn('visit_payments', 'payment_intent_id')) return null;
  const p = await paymentOf(obj);
  return p ? HANDLERS[type](p, obj, type) : null;
}

async function intent(p, pi) {
  const out = await settleIntent(p.id, pi, { wait: true });
  // Stripe has not said what the charge cost: sent again later, and
  // charge.updated may well be here first.
  if (out === 'fee_pending') throw new Error('Stripe has not said what this payment cost yet.');
  return out;
}

async function costed(p, charge) {
  if (charge.status !== 'succeeded' || !charge.balance_transaction) return 'ignored';
  if (p.stripe_fee_cents != null) return 'already';
  const pi = await getPaymentIntent(idOf(charge.payment_intent));
  return pi?.status === 'succeeded' ? intent(p, pi) : 'ignored';
}

const locked = async (c, p) => (await c.query('SELECT * FROM visit_payments WHERE id = $1::uuid FOR UPDATE', [p.id])).rows[0];

/** A refund made anywhere: here, or in Stripe's own dashboard. */
async function refunded(found, charge) {
  const out = await transaction(async (c) => {
    const p = await locked(c, found);
    if (!Number.isInteger(charge.amount_refunded)) return { result: 'ignored' };
    // Its success is still to be heard: Stripe sends this again after it.
    if (p.status === 'charging') throw new Error('A refund arrived before its payment was settled.');
    if (!MONEY_HERE.includes(p.status)) return { result: 'ignored' };    // flagged already: a person refunds it
    if (Math.min(charge.amount_refunded, p.service_cents + p.tip_cents) <= p.refunded_cents) return { result: 'already' };
    return { result: 'refund', p, back: await bookRefund(c, p, charge.amount_refunded) };
  });
  if (out.back) await nowRefunded(out.p, out.back, { name: 'Stripe' });
  return out.result;
}

/**
 * A dispute opened, won or lost. Open, the stylist's share is held (visitShare
 * counts it as nothing); won, it comes back; lost, the payment counts as
 * refunded in full, and Stripe's dispute fee is the stylist's only when the
 * salon's pay settings say so, as for a no-show fee.
 */
async function disputed(found, dispute, type) {
  const lost = dispute.status === 'lost';
  const won = dispute.status === 'won' || dispute.status === 'warning_closed';
  if (type === 'charge.dispute.closed' && !lost && !won) return 'ignored';
  const cost = lost ? await disputeCost(dispute) : 0;
  // Stripe does not keep events in order: an "opened" that arrives after the
  // dispute has closed must not hold the money again.
  if (!lost && !won && CLOSED.includes((await getDispute(dispute.id))?.status)) return 'closed_already';
  return transaction(async (c) => {
    const p = await locked(c, found);
    const charge = idOf(dispute.charge);
    if (lost) {
      if (p.status === 'dispute_lost') return 'already';
      if (p.status !== 'charging' && !MONEY_HERE.includes(p.status)) return 'ignored';
      const { pay } = await salonOf(c, p.tenant_id);
      await c.query(
        `UPDATE visit_payments SET status = 'dispute_lost', charge_id = COALESCE(charge_id, $2::text),
                dispute_fee_cents = $3::int, dispute_fee_payer = $4::text WHERE id = $1::uuid`,
        [p.id, charge, cost, pay.disputeFeePayer]);
      await recordShare(c, p.id, 'dispute_lost');
      if (pay.disputeFeePayer === 'stylist') await recordDisputeFee(c, p, cost);
      return 'lost';
    }
    if (won) {
      if (p.status !== 'disputed') return 'already';
      await c.query(
        `UPDATE visit_payments SET status = CASE WHEN refunded_cents >= service_cents + tip_cents THEN 'refunded' ELSE 'paid' END
          WHERE id = $1::uuid`, [p.id]);
      await recordShare(c, p.id, 'dispute_won');
      return 'won';
    }
    // Refunded in full already, there is nothing to hold, and the visit may
    // since have been paid for another way.
    if (!['paid', 'charging'].includes(p.status)) return 'already';
    await c.query("UPDATE visit_payments SET status = 'disputed', charge_id = COALESCE(charge_id, $2::text) WHERE id = $1::uuid", [p.id, charge]);
    await recordShare(c, p.id, 'dispute');
    return 'disputed';
  });
}

const HANDLERS = {
  'payment_intent.succeeded': intent,
  'payment_intent.payment_failed': intent,
  'payment_intent.requires_action': intent,
  'charge.updated': costed,
  'charge.refunded': refunded,
  'charge.dispute.created': disputed,
  'charge.dispute.closed': disputed,
};
