/**
 * How one charge is divided. Pure integer cents, no I/O, so the money rules
 * can be proved without a database. stylistPct is the STYLIST's share
 * (confirmed by the salon), never the salon's.
 *
 * Stripe's fee is split, each side paying it on its own part (Luis,
 * 2026-12-05, the no-show fee included): the salon on its commission, the
 * stylist on their share. A booth renter's share is the whole charge, so the
 * whole fee is theirs. Then a refund fee the stylist carries (kept on the
 * platform, nothing transferred), then booth rent owed. Whatever is left is
 * theirs.
 */
const cents = (n) => Number.isInteger(n) && n >= 0;

/**
 * One side's part of Stripe's fee: fee x part / whole, a half cent going to
 * the stylist (their part rounds half down). Never more than the part, since
 * the fee is never more than the whole.
 */
export function feePart(feeCents, partCents, wholeCents) {
  if (!wholeCents || !feeCents || !partCents) return 0;
  return Math.floor((2 * feeCents * partCents + wholeCents - 1) / (2 * wholeCents));
}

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
  const stylistPart = renter ? grossCents : commissionCents;
  const stylistFee = feePart(stripeFeeCents, stylistPart, grossCents);
  const salonCents = grossCents - stylistPart - (stripeFeeCents - stylistFee);
  let stylistCents = stylistPart - stylistFee;
  const platformCents = Math.min(stylistCents, platformDueCents);
  stylistCents -= platformCents;
  const rentCents = renter ? Math.min(stylistCents, rentDueCents) : 0;
  stylistCents -= rentCents;
  return { salonCents, stylistCents, rentCents, platformCents };
}

/**
 * Proportional reversal per transfer, never more than is left on it. The total
 * is the refund's share of what was transferred, rounded half up once; it is
 * then split by largest remainder, so the parts add up to exactly the total
 * (rounding each transfer on its own can reverse more than was refunded).
 * Ties go to the larger transfer, then to input order. BigInt keeps the
 * products exact at any size.
 */
export function reversalsFor(transfers, refundCents, grossCents) {
  const gross = BigInt(grossCents);
  const refund = BigInt(refundCents);
  const amounts = transfers.map((t) => BigInt(t.amount_cents));
  const sum = amounts.reduce((n, a) => n + a, 0n);
  const shares = amounts.map(() => 0n);
  if (gross > 0n) {
    const totalToReverse = (sum * refund * 2n + gross) / (2n * gross);
    const parts = amounts.map((a, i) => ({ i, a, floor: (a * refund) / gross, rem: (a * refund) % gross }));
    let spare = totalToReverse - parts.reduce((n, p) => n + p.floor, 0n);
    for (const p of parts) shares[p.i] = p.floor;
    const order = [...parts].sort((x, y) => {
      if (x.rem !== y.rem) return x.rem > y.rem ? -1 : 1;
      if (x.a !== y.a) return x.a > y.a ? -1 : 1;
      return x.i - y.i;
    });
    for (const p of order) {
      if (spare <= 0n) break;
      shares[p.i] += 1n;
      spare -= 1n;
    }
  }
  return transfers.map((t, i) => {
    const left = t.amount_cents - (t.reversed_cents || 0);
    return { kind: t.kind, cents: Math.max(0, Math.min(Number(shares[i]), left)) };
  });
}
