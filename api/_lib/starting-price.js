/**
 * "Starting at": the lowest price a client can be booked at, for the website
 * and online booking (Luis, 2026-11-19 and 2026-12-01, ClickUp 1k58pwrdan3).
 *
 * Worked out from each stylist's own Services & pricing every time it is
 * asked for, by the rule a booking itself is priced by (ownPrice in
 * timing.js, else the menu's). Nothing is stored, so a price changed in the
 * app is the price on the website at once, and nothing is ever invented: a
 * service nobody has priced has no starting price and shows none.
 */
import { query } from './db.js';
import { GOOGLE_CONNECTED_SQL, googleOptional, onlineHidden } from './google-busy.js';
import { chairHasLoginSql } from './noshow-chairs.js';
import { ownPrice, withoutOwnPrices } from './timing.js';

/**
 * Service slug -> dollars. `rows` are one per stylist and service they
 * offer: { service: { slug, name, category, price_cents }, details,
 * bookable }. Only stylists a client can be given online count, because a
 * price nobody online charges is not a starting price. A zero is a box
 * somebody filled in to get past it, not an offer, so it counts as none.
 */
export function startingPrices(rows) {
  const low = new Map();
  for (const { service, details, bookable } of rows) {
    if (!bookable) continue;
    const cents = ownPrice(details, service) ?? service.price_cents;
    if (!(cents > 0)) continue;
    const dollars = cents / 100;
    if (!low.has(service.slug) || dollars < low.get(service.slug)) low.set(service.slug, dollars);
  }
  return low;
}

/** 'hour' for a service the salon charges by the hour, else 'visit' (070). */
export const priceUnit = (v) => (v === 'hour' ? 'hour' : 'visit');

/**
 * One salon's starting prices, service slug -> dollars. Who counts as
 * bookable online is the rule the booking survey uses (services.js), and
 * each stylist's figures are read as a booking reads them (availability.js):
 * a chair with no login is booked at the menu's price, so a price typed for
 * it is never the starting price either.
 */
export async function salonStartingPrices(tenant) {
  const { rows } = await query(
    `SELECT v.slug, v.name, v.category, v.price_cents,
            COALESCE(to_jsonb(u) -> 'services', to_jsonb(s) -> 'service_details', '{}'::jsonb) AS details,
            ((${GOOGLE_CONNECTED_SQL} OR s.slug = ANY($2::text[])) AND NOT (s.slug = ANY($3::text[]))) AS bookable,
            ${chairHasLoginSql('s')} AS has_login
       FROM stylist_services ss
       JOIN stylists s ON s.id = ss.stylist_id AND s.active
       JOIN services v ON v.id = ss.service_id AND v.active
       LEFT JOIN staff_users u ON u.id = s.staff_user_id
      WHERE s.tenant_id = $1`,
    [tenant.id, googleOptional(tenant), onlineHidden(tenant)],
  );
  return startingPrices(rows.map((r) => ({ service: r, details: r.has_login ? r.details : withoutOwnPrices(r.details), bookable: r.bookable })));
}
