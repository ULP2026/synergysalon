/**
 * What one paid visit leaves the stylist, the salon and the rent owed
 * (Luis, 2026-12-01 to 12-03, ClickUp 1k58pwrfa1g). Pure whole cents and no
 * I/O, so the money rules are proved without a database.
 *
 * - Commission: the stylist keeps their % of the service. Booth rent: they
 *   keep the whole service.
 * - Stripe's fee is split, each side paying it on its own part (Luis,
 *   2026-12-05): the salon on its commission, the stylist on their share and
 *   tip, a half cent to the stylist. A booth renter's part is the whole
 *   payment, so the whole fee is theirs.
 * - Rent owed comes after the stylist's fee: from the service share first,
 *   then the tip (Luis, 2026-12-05). Commission never comes from a tip.
 * - Cash, or a card run outside the app, has no fee here, and who kept the
 *   money decides who owes whom: kept by the salon, the stylist's share and
 *   tip are owed to them; kept by the stylist, only the salon's commission is
 *   owed back (a minus), and no rent is withheld from money the salon never
 *   held.
 * - A refund comes off the service first, then the tip. Stripe does not give
 *   its fee back and each side carries its part, so a full refund leaves the
 *   stylist and the salon each minus the part they had borne.
 * - A disputed payment counts as nothing until it is decided; a lost one is
 *   a full refund.
 *
 * The answer is the whole effect of the payment as it stands, never a change:
 * whoever records it (visit-money.js) writes the difference from what is
 * already written, so running it twice writes nothing. `rentHeldCents` is the
 * rent already withheld from this payment, once it has been settled: from
 * then on the rent can only be given back, never taken again at a later due.
 */
import { feePart } from './split.js';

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

  // Each side's part of the fee, as charged: theirs on their share of the
  // service and the tip, the salon's on the rest.
  const feeCents = method === 'card' ? feePart(stripeFeeCents, shareOf(serviceCents) + tipCents, total) : 0;
  const salonBears = method === 'card' ? stripeFeeCents - feeCents : 0;
  const share = shareOf(serviceLeft);
  const salonShare = serviceLeft - share;

  if (method !== 'card' && keptBy === 'stylist') {
    return { serviceLeft, tipLeft, shareCents: share, salonCents: salonShare, feeCents: 0, salonFeeCents: 0, rentCents: 0, stylistCents: -salonShare || 0 };
  }
  // The tip can pay rent too, after the share: it is the last thing taken.
  const rentRoom = renter ? Math.max(0, share - feeCents + tipLeft) : 0;
  const rentCents = Math.min(rentRoom, rentHeldCents ?? rentDueCents);
  const stylistCents = status === 'disputed' ? 0 : share - feeCents - rentCents + tipLeft;
  return { serviceLeft, tipLeft, shareCents: share, salonCents: salonShare - salonBears, feeCents, salonFeeCents: salonBears, rentCents, stylistCents };
}
