/**
 * How a stylist is paid, saved in one way wherever it is chosen: Settings,
 * Money, Stylist pay, or while adding them (Luis, 2026-12-03). It lives on
 * the chair. Somebody just invited has no chair until a service is switched
 * on, so theirs waits on their login (staff_users.pay_arrangement, with the
 * day it was chosen) and syncStylist puts it on the chair it makes.
 */
import { HttpError } from './http.js';
import { arrangementFrom } from './noshow-policy.js';
import { accrueRent, salonToday } from './rent.js';

export const STYLIST_ROW = `s.id, s.tenant_id, s.slug, s.name, s.pay_type, s.stylist_pct, s.rent_cents, s.rent_period,
       to_char(s.rent_starts_on, 'YYYY-MM-DD') AS rent_starts_on,
       to_char(s.rent_accrues_from, 'YYYY-MM-DD') AS rent_accrues_from`;

/** The arrangement as sent, or a 400. `null` takes it away where `clear` allows. */
export function readArrangement(raw, { clear = false } = {}) {
  if (raw === null && clear) return null;
  const a = arrangementFrom(raw);
  if (!a) throw new HttpError(400, 'Check the pay arrangement: a percentage from 0 to 100, or rent with an amount, a period and a start date.');
  return a;
}

/**
 * The day rent may accrue from after this save. A renter's day moves to
 * today whenever the rent itself changes or renting starts again; saving the
 * same arrangement keeps it. Without this, a start date typed in the past
 * would bill every period since, and a renter back from commission would be
 * billed for the commission months.
 */
function accruesFromAfter(row, a, today) {
  if (a.payType !== 'booth_renter') return null;
  const same = row.pay_type === 'booth_renter' && row.rent_accrues_from
    && row.rent_cents === a.rentCents && row.rent_period === a.rentPeriod && row.rent_starts_on === a.rentStartsOn;
  return same ? row.rent_accrues_from : today;
}

/**
 * Saves an arrangement (or null) on a chair. `row` is its STYLIST_ROW, locked.
 * `chosenOn` is the day it was chosen when that was before the chair existed.
 *
 * Periods already begun are owed at the rent in force when they began, so
 * they are accrued from the stored row before it changes. Holding the row
 * also keeps a GET from accruing at the new rent mid-save.
 */
export async function saveArrangement(db, row, a, { timeZone = 'UTC', chosenOn = null } = {}) {
  const now = new Date();
  if (row.pay_type === 'booth_renter') await accrueRent(db, row, now, { timeZone });
  await db.query(
    `UPDATE stylists SET pay_type = $2::text, stylist_pct = $3::numeric, rent_cents = $4::int,
            rent_period = $5::text, rent_starts_on = $6::date, rent_accrues_from = $7::date WHERE id = $1::uuid`,
    [row.id, a?.payType ?? null, a?.stylistPct ?? null, a?.rentCents ?? null, a?.rentPeriod ?? null, a?.rentStartsOn ?? null,
      a ? accruesFromAfter(row, a, chosenOn || salonToday(now, timeZone)) : null],
  );
}

/** Keeps pay for somebody with no chair yet. */
export const keepForChair = (db, staffId, a, timeZone = 'UTC') => db.query(
  'UPDATE staff_users SET pay_arrangement = $2::jsonb WHERE id = $1::uuid',
  [staffId, a ? JSON.stringify({ ...a, savedOn: salonToday(new Date(), timeZone) }) : null]);

/** Puts kept pay on the chair just made for them, unless the chair has some already, and forgets it. */
export async function moveToChair(db, tenantId, staffId, kept, stylistId) {
  const a = arrangementFrom(kept);
  const { rows: [row] } = await db.query(`SELECT ${STYLIST_ROW} FROM stylists s WHERE s.id = $1::uuid FOR UPDATE`, [stylistId]);
  if (a && row && !row.pay_type) {
    const { rows: [t] } = await db.query('SELECT timezone FROM tenants WHERE id = $1::uuid', [tenantId]);
    await saveArrangement(db, row, a, { timeZone: t?.timezone || 'UTC', chosenOn: /^\d{4}-\d{2}-\d{2}$/.test(kept.savedOn) ? kept.savedOn : null });
  }
  await db.query('UPDATE staff_users SET pay_arrangement = NULL WHERE id = $1::uuid', [staffId]);
}
