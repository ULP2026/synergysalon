/**
 * How one charge is divided. Pure integer cents, no I/O, so the money rules
 * can be proved without a database. stylistPct is the STYLIST's share
 * (confirmed by the salon), never the salon's.
 *
 * Order matters: the Stripe fee comes out of the stylist's share first, then
 * a refund fee they carry (kept on the platform, nothing transferred), then
 * booth rent owed. Whatever is left is theirs.
 */
const cents = (n) => Number.isInteger(n) && n >= 0;

export function splitCharge({ grossCents, stripeFeeCents, arrangement, rentDueCents = 0, platformDueCents = 0 }) {
  for (const n of [grossCents, stripeFeeCents, rentDueCents, platformDueCents]) {
    if (!cents(n)) throw new TypeError('Amounts must be whole cents, zero or more.');
  }
  // Stripe never takes more than it charged; a fee above the gross means the
  // figures are mixed up (another charge's fee, dollars for cents), and
  // splitting them would quietly book the difference as the salon's loss.
  if (stripeFeeCents > grossCents) throw new RangeError('The Stripe fee cannot be more than the charge.');
  if (!arrangement || (arrangement.payType !== 'commission' && arrangement.payType !== 'booth_renter')) {
    throw new Error("Set the stylist's pay arrangement first.");
  }
  const renter = arrangement.payType === 'booth_renter';
  // Basis points keep the arithmetic whole: a float percentage times cents
  // lands a hair under an exact half-cent and rounds the wrong way. A half
  // cent goes to the stylist.
  const bp = Math.round(Number(arrangement.stylistPct) * 100);
  const commissionCents = renter ? 0 : Math.floor((grossCents * bp + 5000) / 10000);
  let salonCents = renter ? 0 : grossCents - commissionCents;
  let stylistCents = grossCents - salonCents - stripeFeeCents;
  // A fee bigger than the stylist's share is the salon's loss to bear, not a negative payout.
  if (stylistCents < 0) { salonCents += stylistCents; stylistCents = 0; }
  const platformCents = Math.min(stylistCents, platformDueCents);
  stylistCents -= platformCents;
  const rentCents = renter ? Math.min(stylistCents, rentDueCents) : 0;
  stylistCents -= rentCents;
  return { salonCents, stylistCents, rentCents, platformCents };
}

/** Proportional reversal per transfer, never more than is left on it. */
export function reversalsFor(transfers, refundCents, grossCents) {
  return transfers.map((t) => {
    const share = grossCents > 0 ? Math.floor((t.amount_cents * refundCents * 2 + grossCents) / (2 * grossCents)) : 0;
    const left = t.amount_cents - (t.reversed_cents || 0);
    return { kind: t.kind, cents: Math.max(0, Math.min(share, left)) };
  });
}
