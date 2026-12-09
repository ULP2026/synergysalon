/**
 * A stylist's own no-show and late-cancel fee, as typed: dollars, or null
 * for none. One rule for both places it is typed (the stylist's own
 * settings beside their prices, profile.js; and the owner's No-show policy
 * card, money.js, asked for 2026-12-09), so neither can store what the
 * other refuses.
 *
 * $0 or empty is no fee, and then no card is asked for (Luis via Chief,
 * 2026-12-02): there is no salon fee behind it. A fee is at least 50 cents,
 * the smallest Stripe charges, so a smaller one could never be charged.
 */
import { HttpError } from './http.js';

export function readNoShowFee(value) {
  const fee = value === '' || value == null ? null : Number(value);
  if (fee != null && (!Number.isFinite(fee) || fee < 0 || (fee > 0 && fee < 0.5) || fee > 1000)) {
    throw new HttpError(400, 'A no-show fee is $0 (none) or from $0.50 to $1,000.');
  }
  return fee == null ? null : Math.round(fee * 100) / 100;
}
