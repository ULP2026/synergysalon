/**
 * What Stripe's webhook does once a no-show fee's money moves (card on file):
 * a fee that succeeded is split and paid out, a refund or a dispute takes the
 * split back. The webhook already calls these for their events; until the
 * settlement step is built they do nothing, so an event that arrives early is
 * recorded in stripe_events and otherwise left alone.
 */

/** A no-show fee's PaymentIntent succeeded. */
export async function settleFee(_db, _paymentIntent) {}

/** A fee's charge was refunded, in part or in full. */
export async function onRefund(_db, _charge) {}

/** A fee's charge was disputed, or a dispute closed. */
export async function onDispute(_db, _dispute) {}
