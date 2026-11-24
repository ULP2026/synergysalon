/**
 * Booth rent as a ledger. Each period of rent is one `accrual` row owed to
 * the salon; money later withheld from a stylist's fee income is a negative
 * `holdback` row, a returned one a `restore`. What is due is the sum, so a
 * short week is carried until paid, and nothing is ever edited in place.
 *
 * Periods are calendar dates, not instants: "today" is taken in the salon's
 * zone (callers pass it) so a late-evening booking does not belong to
 * tomorrow's week.
 *
 * Rows other than the accrual carry the start of the rent period they
 * happened in (their period_start), which is what lets carry-forward-off
 * look only at the current period.
 */

const DAY = 86400000;

const parse = (d) => {
  if (d instanceof Date) return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()); // pg reads a date column as local midnight
  const [y, m, day] = String(d).slice(0, 10).split('-').map(Number);
  return Date.UTC(y, m - 1, day);
};
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
const todayIn = (now, timeZone) => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);

/** Period start dates from `startsOn` up to and including the one holding `today` (a YYYY-MM-DD). */
function startsUpTo(period, startsOn, today) {
  const first = parse(startsOn);
  const end = parse(today);
  const out = [];
  if (end < first) return out;
  if (period === 'week') {
    for (let t = first; t <= end; t += 7 * DAY) out.push(iso(t));
  } else if (period === 'month') {
    const anchor = new Date(first);
    const want = anchor.getUTCDate();
    for (let n = 0; ; n += 1) {
      const y = anchor.getUTCFullYear();
      const m = anchor.getUTCMonth() + n;
      const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
      const t = Date.UTC(y, m, Math.min(want, last));
      if (t > end) break;
      out.push(iso(t));
    }
  }
  return out;
}

/** The next period start after `from` (a YYYY-MM-DD) under a schedule. */
export function nextStart(period, startsOn, from) {
  const t = parse(from);
  if (period === 'week') return iso(t + 7 * DAY);
  const want = new Date(parse(startsOn)).getUTCDate();
  const d = new Date(t);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + 1;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return iso(Date.UTC(y, m, Math.min(want, last)));
}

export function periodStarts(period, startsOn, now, { timeZone = 'UTC' } = {}) {
  return startsUpTo(period, startsOn, todayIn(now, timeZone));
}

/** Today's date (YYYY-MM-DD) on the salon's clock. */
export const salonToday = (now, timeZone = 'UTC') => todayIn(now, timeZone);

/**
 * Idempotent: an accrual is written once per period, whatever the rent is
 * later changed to.
 *
 * Rent accrues from the period holding the later of rent_starts_on and
 * rent_accrues_from (the day the arrangement was saved). rent_starts_on alone
 * only fixes the weekday or day of the month: read as "charge from here" it
 * turned a start typed in the past into years of back rent, and a renter who
 * went on commission and back into rent for the commission months. A renter
 * with no rent_accrues_from accrues nothing, since only saving the
 * arrangement records it and owing nothing is the safe reading of a row set
 * up any other way.
 */
export async function accrueRent(db, stylist, now, { timeZone = 'UTC' } = {}) {
  const s = stylist;
  if (!s || s.pay_type !== 'booth_renter' || s.rent_cents == null || !s.rent_period || !s.rent_starts_on
    || !s.rent_accrues_from) return;
  const startsOn = iso(parse(s.rent_starts_on));
  const accruesFrom = iso(parse(s.rent_accrues_from));
  const first = accruesFrom > startsOn ? startsUpTo(s.rent_period, startsOn, accruesFrom).at(-1) : startsOn;
  // Each accrual records where it ends (exclusive), under the schedule in force
  // then. A changed schedule (new start date, week to month) only accrues
  // periods starting on or after that end, so no day is charged twice.
  // ON CONFLICT stays as the race guard.
  const { rows: [last] } = await db.query(
    `SELECT to_char(period_end, 'YYYY-MM-DD') AS e
       FROM holdback_ledger WHERE stylist_id = $1::uuid AND kind = 'accrual'
      ORDER BY period_start DESC LIMIT 1`, [s.id],
  );
  // Every accrual has its end (holdback_ledger_accrual_period_check).
  const floor = last ? last.e : null;
  for (const p of periodStarts(s.rent_period, startsOn, now, { timeZone })) {
    if (p < first || (floor && p < floor)) continue;
    await db.query(
      `INSERT INTO holdback_ledger (tenant_id, stylist_id, owed_to, kind, period_start, period_end, amount_cents)
       VALUES ($1::uuid, $2::uuid, 'salon', 'accrual', $3::date, $4::date, $5::int)
       ON CONFLICT (stylist_id, period_start) WHERE kind = 'accrual' DO NOTHING`,
      [s.tenant_id, s.id, p, nextStart(s.rent_period, startsOn, p), s.rent_cents],
    );
  }
}

/**
 * Start of the rent period holding `moment`; with no schedule, the moment's
 * own date, so every ledger row has a period and carry-forward-off can pick
 * out the current one.
 */
export function periodStartFor(stylist, moment, { timeZone = 'UTC' } = {}) {
  const s = stylist || {};
  if (s.pay_type === 'booth_renter' && s.rent_period && s.rent_starts_on) {
    const p = periodStarts(s.rent_period, s.rent_starts_on, moment, { timeZone }).at(-1);
    if (p) return p;
  }
  return todayIn(moment, timeZone);
}

async function scheduleOf(db, stylistId) {
  const { rows: [s] } = await db.query(
    "SELECT pay_type, rent_cents, rent_period, to_char(rent_starts_on, 'YYYY-MM-DD') AS rent_starts_on FROM stylists WHERE id = $1::uuid", [stylistId],
  );
  return s || {};
}

export async function ledgerDue(db, stylistId, now, { carryForward = true, timeZone = 'UTC' } = {}) {
  let rent;
  const sched = await scheduleOf(db, stylistId);
  // Old accruals stay as history, but rent is collected only while the stylist is a renter on a full schedule.
  const renting = sched.pay_type === 'booth_renter' && sched.rent_cents != null && sched.rent_period && sched.rent_starts_on;
  if (!renting) {
    rent = { c: 0 };
  } else if (carryForward) {
    ({ rows: [rent] } = await db.query(
      "SELECT coalesce(sum(amount_cents), 0)::int AS c FROM holdback_ledger WHERE stylist_id = $1::uuid AND owed_to = 'salon'", [stylistId],
    ));
  } else {
    const { rent_period: period, rent_starts_on: startsOn } = sched;
    const current = period && startsOn ? periodStarts(period, startsOn, now, { timeZone }).at(-1) : null;
    ({ rows: [rent] } = current
      ? await db.query(
        `SELECT coalesce(sum(amount_cents), 0)::int AS c FROM holdback_ledger
          WHERE stylist_id = $1::uuid AND owed_to = 'salon' AND period_start = $2::date`, [stylistId, current],
      )
      : { rows: [{ c: 0 }] });
  }
  const { rows: [plat] } = await db.query(
    "SELECT coalesce(sum(amount_cents), 0)::int AS c FROM holdback_ledger WHERE stylist_id = $1::uuid AND owed_to = 'platform'", [stylistId],
  );
  return { rentCents: Math.max(0, rent.c), platformCents: Math.max(0, plat.c) };
}

/**
 * Withheld is every non-accrual salon row inside a period that has an accrual
 * (holdbacks, restores, rent paid outside the app, adjustments). Rows outside
 * any such period (no period_start, or one nobody accrued) come back as
 * otherCents, so with carry-forward on
 * max(0, sum(owed - withheld) + otherCents) is dueCents. balanceCents is the
 * signed salon total before clamping (negative is an overpayment).
 * With carry-forward off, dueCents is the current period's owed less withheld
 * (floored at 0), and currentPeriodStart names it.
 */
export async function rentStatement(db, stylistId, now, { carryForward = true, timeZone = 'UTC' } = {}) {
  const { rows } = await db.query(
    `SELECT to_char(period_start, 'YYYY-MM-DD') AS p,
            coalesce(sum(amount_cents) FILTER (WHERE kind = 'accrual'), 0)::int AS owed,
            coalesce(-sum(amount_cents) FILTER (WHERE kind <> 'accrual'), 0)::int AS withheld
       FROM holdback_ledger
      WHERE stylist_id = $1::uuid AND owed_to = 'salon' AND period_start IS NOT NULL
      GROUP BY period_start
     HAVING bool_or(kind = 'accrual')
      ORDER BY period_start DESC`,
    [stylistId],
  );
  const { rows: [tot] } = await db.query(
    `SELECT coalesce(sum(amount_cents), 0)::int AS balance,
            coalesce(sum(amount_cents) FILTER (WHERE kind <> 'accrual' AND (period_start IS NULL OR period_start NOT IN (
              SELECT period_start FROM holdback_ledger
               WHERE stylist_id = $1::uuid AND owed_to = 'salon' AND kind = 'accrual'))), 0)::int AS other
       FROM holdback_ledger WHERE stylist_id = $1::uuid AND owed_to = 'salon'`,
    [stylistId],
  );
  const sched = await scheduleOf(db, stylistId);
  const currentPeriodStart = sched.rent_period && sched.rent_starts_on
    ? periodStarts(sched.rent_period, sched.rent_starts_on, now, { timeZone }).at(-1) || null : null;
  const { rentCents } = await ledgerDue(db, stylistId, now, { carryForward, timeZone });
  return {
    periods: rows.map((r) => ({ periodStart: r.p, owedCents: r.owed, withheldCents: r.withheld })),
    otherCents: tot.other,
    balanceCents: tot.balance,
    currentPeriodStart,
    dueCents: rentCents,
  };
}
