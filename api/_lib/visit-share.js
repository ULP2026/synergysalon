/**
 * What one paid visit leaves the stylist, the salon and the rent owed
 * (Luis, 2026-12-01 to 12-03, ClickUp 1k58pwrfa1g). Pure whole cents and no
 * I/O, so the money rules are proved without a database.
 *
 * - Commission: the stylist keeps their % of the service. Booth rent: they
 *   keep the whole service.
 * - Stripe's fee comes out of the stylist's service share first, then rent
 *   owed. The tip is theirs and is used for neither, except where the fee is
 *   bigger than the share; what even the tip cannot cover is the salon's.
 * - Cash, or a card run outside the app, has no fee here, and who kept the
 *   money decides who owes whom: kept by the salon, the stylist's share and
 *   tip are owed to them; kept by the stylist, only the salon's commission is
 *   owed back (a minus), and no rent is withheld from money the salon never
 *   held.
 * - A refund comes off the service first, then the tip. Stripe does not give
 *   its fee back and the stylist carries it, so a full refund leaves them
 *   minus the fee they had borne.
 * - A disputed payment counts as nothing until it is decided; a lost one is
 *   a full refund.
 *
 * The answer is the whole effect of the payment as it stands, never a change:
 * whoever records it (visit-money.js) writes the difference from what is
 * already written, so running it twice writes nothing. `rentHeldCents` is the
 * rent already withheld from this payment, once it has been settled: from
 * then on the rent can only be given back, never taken again at a later due.
 */
const cents = (n) => Number.isInteger(n) && n >= 0;

export function visitShare({
  serviceCents, tipCents, stripeFeeCents = 0, refundedCents = 0, arrangement,
  rentDueCents = 0, rentHeldCents = null, method = 'card', keptBy = null, status = 'paid',
}) {
  for (const n of [serviceCents, tipCents, stripeFeeCents, refundedCents, rentDueCents, rentHeldCents ?? 0]) {
    if (!cents(n)) throw new TypeError('Amounts must be whole cents, zero or more.');
  }
  const total = serviceCents + tipCents;
  if (stripeFeeCents > total) throw new RangeError('The Stripe fee cannot be more than the payment.');
  if (refundedCents > total) throw new RangeError('More was refunded than was paid.');
  if (!arrangement || !['commission', 'booth_renter'].includes(arrangement.payType)) {
    throw new Error("Set the stylist's pay first.");
  }
  if (method !== 'card' && keptBy !== 'salon' && keptBy !== 'stylist') throw new Error('Say who kept the money.');

  const renter = arrangement.payType === 'booth_renter';
  // Basis points keep the arithmetic whole; a half cent goes to the stylist.
  const bp = Math.round(Number(arrangement.stylistPct) * 100);
  const shareOf = (c) => (renter ? c : Math.floor((c * bp + 5000) / 10000));

  const back = status === 'dispute_lost' ? total : refundedCents;
  const serviceLeft = Math.max(0, serviceCents - back);
  const tipLeft = tipCents - Math.max(0, back - serviceCents);

  // How much of the fee was theirs to carry when it was charged.
  const feeCents = method === 'card' ? Math.min(stripeFeeCents, shareOf(serviceCents) + tipCents) : 0;
  const salonBears = method === 'card' ? stripeFeeCents - feeCents : 0;
  const share = shareOf(serviceLeft);
  const salonShare = serviceLeft - share;

  if (method !== 'card' && keptBy === 'stylist') {
    return { serviceLeft, tipLeft, shareCents: share, salonCents: salonShare, feeCents: 0, rentCents: 0, stylistCents: -salonShare || 0 };
  }
  const rentRoom = renter ? Math.max(0, share - feeCents) : 0;
  const rentCents = Math.min(rentRoom, rentHeldCents ?? rentDueCents);
  const stylistCents = status === 'disputed' ? 0 : share - feeCents - rentCents + tipLeft;
  return { serviceLeft, tipLeft, shareCents: share, salonCents: salonShare - salonBears, feeCents, rentCents, stylistCents };
}
