/**
 * Each person's balance from paid visits (Luis, 2026-12-01 to 12-03), and the
 * rent withheld from them. visitShare (visit-share.js) says what a payment
 * leaves as it stands; this writes the difference between that and what is
 * already written, under the payment's lock, so a webhook sent twice, a
 * refund and a dispute all go through the one function and none counts twice.
 *
 * A balance belongs to the chair, which outlives a login, except the pay the
 * owner adds for somebody who has no chair, which belongs to the person.
 * Rows are only ever added: a correction is another row.
 *
 * Nothing here talks to Stripe, and nothing here is asked unless
 * TICKET_CHECKOUT is on or a payment made under it changes later.
 */
import { isAgency, isSalonDevice } from './auth.js';
import { query, transaction } from './db.js';
import { UUID, decidingChairIds } from './fees.js';
import { HttpError } from './http.js';
import { stylistLoginSql } from './noshow-chairs.js';
import { accrueRent, ledgerDue, salonToday } from './rent.js';
import { seesAll } from './scope.js';
import { periodFor, salonOf, stylistOf } from './settlement.js';
import { visitNameSql } from './visit.js';
import { visitShare } from './visit-share.js';

/**
 * The whole feature's switch: taking payment on a ticket, balances from paid
 * visits, stylists pricing their own ticket, saving a card from a client's
 * profile. Off (the default), the app is as it was before any of it.
 */
export const ticketCheckoutOn = () => process.env.TICKET_CHECKOUT === 'on';

/**
 * A saved card as a way to pay at Checkout (item 3, 2026-12-14). Its own
 * switch, off unless SAVED_CARD_CHECKOUT=on: the cards were saved under the
 * no-show wording, so Chief ruled it stays off on live until the client's
 * own signature is built and tested. Cash and outside-card do not ask it.
 */
export const savedCardCheckoutOn = () => process.env.SAVED_CARD_CHECKOUT === 'on';

// Money that has moved, however it stands now. A try that is still going or
// was refused has nothing to record.
const MOVED = ['paid', 'refunded', 'disputed', 'dispute_lost'];
const OWED = `kind IN ('visit','refund','dispute','dispute_won','dispute_lost')`;

/**
 * Bring the balance and the rent into line with a payment as it now stands.
 * `kind` names why, for the person's list. Returns the share, or null while
 * there is nothing to say yet: no money has moved, or Stripe has not said
 * what the card cost (charge.updated brings that and this runs again).
 *
 * The rent due is read once, when the payment is first recorded, as at the
 * moment it was paid; what was withheld then is kept on the payment, and a
 * refund or a lost dispute can only give some of it back. The stylist's row
 * is locked while it is read, so two visits paid at once cannot both be used
 * for the same rent.
 */
export async function recordShare(c, paymentId, kind = 'visit') {
  const { rows: [p] } = await c.query('SELECT * FROM visit_payments WHERE id = $1::uuid FOR UPDATE', [paymentId]);
  if (!p || !MOVED.includes(p.status)) return null;
  if (p.method === 'card' && p.stripe_fee_cents == null) return null;

  const stylist = await stylistOf(c, p.stylist_id);
  const { timeZone, pay } = await salonOf(c, p.tenant_id);
  const when = new Date(p.charged_at || p.authorized_at);
  const first = p.rent_held_cents == null;
  let due = 0;
  if (first) {
    await accrueRent(c, stylist, when, { timeZone });
    due = (await ledgerDue(c, stylist.id, when, { carryForward: pay.rentCarryForward, timeZone })).rentCents;
  }
  const share = visitShare({
    serviceCents: p.service_cents,
    tipCents: p.tip_cents,
    stripeFeeCents: p.stripe_fee_cents ?? 0,
    refundedCents: p.refunded_cents,
    arrangement: p.arrangement,
    rentDueCents: due,
    rentHeldCents: p.rent_held_cents,
    method: p.method,
    keptBy: p.kept_by,
    status: p.status,
  });
  if (first) await c.query('UPDATE visit_payments SET rent_held_cents = $2::int WHERE id = $1::uuid', [p.id, share.rentCents]);

  const { rows: [l] } = await c.query(
    'SELECT COALESCE(-sum(amount_cents), 0)::int AS held FROM holdback_ledger WHERE visit_payment_id = $1::uuid', [p.id]);
  const rent = share.rentCents - l.held;
  if (rent !== 0) {
    await c.query(
      `INSERT INTO holdback_ledger (tenant_id, stylist_id, owed_to, kind, period_start, amount_cents, visit_payment_id)
       VALUES ($1::uuid, $2::uuid, 'salon', $3::text, $4::date, $5::int, $6::uuid)`,
      [p.tenant_id, p.stylist_id, rent > 0 ? 'holdback' : 'restore',
        await periodFor(c, p.stylist_id, salonToday(when, timeZone)), -rent, p.id]);
  }

  const { rows: [b] } = await c.query(
    `SELECT COALESCE(sum(amount_cents), 0)::int AS cents FROM balance_entries WHERE visit_payment_id = $1::uuid AND ${OWED}`, [p.id]);
  const change = share.stylistCents - b.cents;
  if (change !== 0) {
    await c.query(
      `INSERT INTO balance_entries (tenant_id, stylist_id, visit_payment_id, kind, amount_cents, breakdown)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::int, $6::jsonb)`,
      [p.tenant_id, p.stylist_id, p.id, kind, change, JSON.stringify(share)]);
  }
  return share;
}

/** A lost dispute's own fee, when the salon's setting says the stylist carries it. Once for a payment. */
export async function recordDisputeFee(c, p, cents) {
  if (!(cents > 0)) return;
  const { rows } = await c.query("SELECT 1 FROM balance_entries WHERE visit_payment_id = $1::uuid AND kind = 'dispute_fee'", [p.id]);
  if (rows.length) return;
  await c.query(
    `INSERT INTO balance_entries (tenant_id, stylist_id, visit_payment_id, kind, amount_cents)
     VALUES ($1::uuid, $2::uuid, $3::uuid, 'dispute_fee', $4::int)`,
    [p.tenant_id, p.stylist_id, p.id, -cents]);
}

const on = (db) => (db ? db.query.bind(db) : query);

/**
 * Go-live for payouts (Chief, 2026-12-07): PAYOUTS_FROM, a timestamp with its
 * offset ("2026-12-10T00:00:00-05:00"). Cash Out may pay only card tickets
 * charged from then on, and the pay the owner adds from then on. Unset, or
 * anything less exact (a bare date is midnight UTC, the evening before in
 * Florida), and nothing is payable: the balance fails closed at $0.
 */
const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
export function payoutsFrom() {
  const v = String(process.env.PAYOUTS_FROM || '').trim();
  const at = STAMP.test(v) ? new Date(v) : null;
  return at && !Number.isNaN(at.getTime()) ? at.toISOString() : null;
}

/**
 * Whether a balance row may be cashed out, `at` being go-live's parameter.
 * A visit's rows (the share, a refund, a dispute and its fee) follow their
 * payment, taken from go-live: a card ticket counts. A cash or outside-card
 * ticket the salon kept never does: that money did not pass through the
 * salon's Stripe, and past visits must never read as owed. One the stylist
 * kept does, because what it writes is the salon's share coming off (Luis:
 * the cash is already theirs), never more than nothing; left out, that share
 * would be paid out of the card money. Added pay counts from go-live, and so
 * does its undo, judged by the pay it undoes, so taking back early pay cannot
 * pull the balance below what was counted. A null go-live makes every row
 * false.
 *
 * A visit can be paid for on any day (RJ, 2026-12-16), and one paid ahead
 * counts from the day of the visit on the salon's clock: until then the work
 * is not done, and a refund would come after the money had left. Those rows
 * are aheadSql's.
 */
const visitSql = (e, at, day) => `EXISTS (SELECT 1 FROM visit_payments pp
                     JOIN appointments pa ON pa.id = pp.appointment_id
                     JOIN tenants pt ON pt.id = pp.tenant_id
                   WHERE pp.id = ${e}.visit_payment_id
                     AND (pp.method = 'card' OR pp.kept_by = 'stylist')
                     AND COALESCE(pp.charged_at, pp.authorized_at) >= ${at}
                     AND (pa.starts_at AT TIME ZONE pt.timezone)::date ${day} (now() AT TIME ZONE pt.timezone)::date)`;
export const payableSql = (e, at) => `(CASE WHEN ${e}.visit_payment_id IS NOT NULL
      THEN ${visitSql(e, at, '<=')}
      ELSE COALESCE((SELECT o.created_at FROM balance_entries o WHERE o.id = ${e}.undoes), ${e}.created_at) >= ${at} END)`;

/** The rows payableSql will count once their visit's day comes. */
const aheadSql = (e, at) => visitSql(e, at, '>');

/** The first cash out a person makes is $1 at most (Chief), until one has been paid. */
export const FIRST_CAP_CENTS = 100;

/**
 * A person's balance. Their chairs are stylistLoginSql's, as for deciding a
 * fee, so an owner with a chair of their own (matched by first name) has
 * theirs too. `stylistId` is the chair a cash out is taken from.
 *
 * Only cash outs made from this balance count against it (from_ledger):
 * every balance started at $0 at go-live, and an earlier cash out paid for
 * earlier work. What is owed back (a refund after the money was paid out)
 * is never a negative figure to the person: it waits for the next visit.
 */
export async function ledgerBalance(user, db = null) {
  return balanceAt(user.tenant_id, user.id, await decidingChairIds(db || { query }, user), db);
}

/**
 * The same for named chairs and, if there is one, a login: what removing
 * somebody would leave behind. Only what Cash Out may pay (payableSql), less
 * the cash outs made from it since go-live; a cash out before go-live paid
 * for something else. `capCents` is the most the next cash out may be, null
 * once one has been paid since go-live. One still on its way takes its part
 * of the cap, so two presses at once cannot each send the first $1.
 */
export async function balanceAt(tenantId, staffId, ids, db = null) {
  const { rows: [r] } = await on(db)(
    `SELECT (SELECT COALESCE(sum(e.amount_cents), 0)::bigint FROM balance_entries e
              WHERE e.tenant_id = $1::uuid AND (e.stylist_id = ANY($2::uuid[]) OR e.staff_user_id = $3::uuid)
                AND ${payableSql('e', '$4::timestamptz')}) AS earned,
            (SELECT COALESCE(sum(e.amount_cents), 0)::bigint FROM balance_entries e
              WHERE e.tenant_id = $1::uuid AND (e.stylist_id = ANY($2::uuid[]) OR e.staff_user_id = $3::uuid)
                AND ${aheadSql('e', '$4::timestamptz')}) AS ahead,
            COALESCE(sum(amount_cents) FILTER (WHERE status = 'paid'), 0)::bigint AS paid,
            COALESCE(sum(amount_cents) FILTER (WHERE status = 'processing'), 0)::bigint AS pending,
            count(*) FILTER (WHERE status = 'paid')::int AS paid_count,
            (SELECT count(*)::int FROM visit_payments WHERE stylist_id = ANY($2::uuid[]) AND method = 'card'
                AND status IN ('charging', 'paid') AND stripe_fee_cents IS NULL
                AND COALESCE(charged_at, authorized_at) >= $4::timestamptz) AS settling
       FROM cashout_requests
      WHERE tenant_id = $1::uuid AND from_ledger AND created_at >= $4::timestamptz
        AND (stylist_id = ANY($2::uuid[]) OR (stylist_id IS NULL AND staff_user_id = $3::uuid))`,
    [tenantId, ids, staffId, payoutsFrom()],
  );
  const left = Number(r.earned) - Number(r.paid) - Number(r.pending);
  return {
    hasChair: ids.length > 0,
    earnedCents: Number(r.earned),
    paidCents: Number(r.paid),
    pendingCents: Number(r.pending),
    availableCents: Math.max(0, left),
    owedCents: Math.max(0, -left),
    settling: r.settling,
    // Paid ahead for visits still to come: theirs on the day of each.
    aheadCents: Math.max(0, Number(r.ahead)),
    capCents: r.paid_count ? null : Math.max(0, FIRST_CAP_CENTS - Number(r.pending)),
    stylistId: ids[0] || null,
  };
}

const SHOWN = 1000;               // the newest; the totals always count every one

/** Everything behind a balance, newest first, in payroll's own shape and adding up to it. */
export async function balanceRows(user, db = null) {
  const q = on(db);
  const ids = await decidingChairIds(db || { query }, user);
  const params = [user.tenant_id, ids, user.id, payoutsFrom()];
  // The balance's own rule, so the list always adds up to it.
  const mine = `e.tenant_id = $1::uuid AND (e.stylist_id = ANY($2::uuid[]) OR e.staff_user_id = $3::uuid)
      AND ${payableSql('e', '$4::timestamptz')}`;
  const { rows: [t] } = await q(
    `SELECT count(DISTINCT COALESCE(e.visit_payment_id, e.undoes, e.id))::int AS count, COALESCE(sum(e.amount_cents), 0)::bigint AS cents
       FROM balance_entries e WHERE ${mine}`, params);
  const { rows } = await q(
    `SELECT g.id, g.cents, g.at, p.method, p.status, p.kept_by, p.service_cents, p.tip_cents, p.refunded_cents, p.stripe_fee_cents, p.lines,
            a.ref, COALESCE(NULLIF(ct.name, ''), a.guest_name) AS client, ${visitNameSql()} AS service, n.note,
            (SELECT b.breakdown FROM balance_entries b WHERE b.visit_payment_id = p.id AND b.breakdown IS NOT NULL
              ORDER BY b.created_at DESC, b.id DESC LIMIT 1) AS share
       FROM (SELECT COALESCE(e.visit_payment_id, e.undoes, e.id) AS id, sum(e.amount_cents)::int AS cents, min(e.created_at) AS at
               FROM balance_entries e WHERE ${mine} GROUP BY 1) g
       LEFT JOIN visit_payments p ON p.id = g.id
       LEFT JOIN appointments a ON a.id = p.appointment_id
       LEFT JOIN services v ON v.id = a.service_id
       LEFT JOIN contacts ct ON ct.id = a.contact_id
       LEFT JOIN balance_entries n ON n.id = g.id
      ORDER BY g.at DESC, g.id LIMIT ${SHOWN}`, params);
  return {
    count: t.count,
    unpriced: 0,                  // a visit with no price cannot be paid for
    totalCents: Number(t.cents),
    rows: rows.map((r) => (r.method ? {
      id: r.id,
      kind: 'visit',
      ref: r.ref,
      at: r.at,
      client: r.client,
      service: (Array.isArray(r.lines) && r.lines.map((x) => x?.name).filter(Boolean).join(' + ')) || r.service,
      method: r.method,
      keptBy: r.kept_by,
      status: r.status,
      serviceCents: r.service_cents,
      tipCents: r.tip_cents,
      refundedCents: r.refunded_cents,
      // What came out of this person's money, so the line adds up to what
      // they got: their own part of Stripe's fee (the salon pays the rest on
      // its commission, Luis 2026-12-05), and the salon's commission itself.
      stripeFeeCents: r.share ? (r.share.feeCents ?? 0) : (r.stripe_fee_cents ?? 0),
      salonCents: r.share ? Math.max(0, (r.share.serviceLeft ?? 0) - (r.share.shareCents ?? 0)) : 0,
      rentCents: r.share?.rentCents ?? 0,
      cents: r.cents,
    } : {
      id: r.id, kind: 'staff_pay', ref: null, at: r.at, client: null, service: r.note || 'Pay', cents: r.cents,
    })),
  };
}

// ── Pay the owner adds for somebody without a chair ─────────────────────

const MAX_PAY = 5000000;          // $50,000: a typo guard, not a policy
const ownerOnly = (user) => {
  if (!seesAll(user)) throw new HttpError(403, "Only the salon owner or an admin can add to somebody's pay.");
};

/**
 * Adds pay for a team member without a chair, who then cashes it out as a
 * stylist does. Anybody with a chair is refused: theirs comes from paid
 * visits (a chair switched off takes none, so it does not count).
 * `requestId` is the press, so a resent request adds it once.
 */
export async function addStaffPay(tenant, user, { staffId, amountCents, note, requestId } = {}) {
  ownerOnly(user);
  if (!UUID.test(String(staffId || ''))) throw new HttpError(404, 'No such team member.');
  if (!UUID.test(String(requestId || ''))) throw new HttpError(400, 'Send a requestId with this.');
  if (!Number.isInteger(amountCents) || amountCents <= 0 || amountCents > MAX_PAY) {
    throw new HttpError(400, 'Type the amount in dollars, more than zero.');
  }
  return transaction(async (c) => {
    const { rows: [who] } = await c.query(
      "SELECT id, tenant_id, name, email, role FROM staff_users WHERE id = $1::uuid AND tenant_id = $2::uuid AND status = 'active' FOR UPDATE",
      [staffId, tenant.id]);
    if (!who || isAgency(who) || isSalonDevice(who)) throw new HttpError(404, 'No such team member.');
    const { rows: chairs } = await c.query(
      'SELECT 1 FROM stylists WHERE active AND id = ANY($1::uuid[])', [await decidingChairIds(c, who)]);
    if (chairs.length) {
      throw new HttpError(409, `${who.name} has a chair, so their pay comes from their paid visits.`, 'HAS_CHAIR');
    }
    await c.query(
      `INSERT INTO balance_entries (tenant_id, staff_user_id, staff_name, kind, amount_cents, note, request_id, created_by, created_by_name)
       VALUES ($1::uuid, $2::uuid, $3::text, 'staff_pay', $4::int, $5::text, $6::uuid, $7::uuid, $8::text)
       ON CONFLICT (request_id) DO NOTHING`,
      [tenant.id, who.id, who.name, amountCents, String(note || '').trim().slice(0, 300) || null, requestId, user.id, user.name || user.email]);
    return { staffId: who.id };
  });
}

/** Takes a piece of added pay back, once. Already cashed out, it waits for their next pay. */
export async function undoStaffPay(tenant, user, entryId) {
  ownerOnly(user);
  if (!UUID.test(String(entryId || ''))) throw new HttpError(404, 'No such pay.');
  return transaction(async (c) => {
    const { rows: [e] } = await c.query(
      "SELECT * FROM balance_entries WHERE id = $1::uuid AND tenant_id = $2::uuid AND kind = 'staff_pay' FOR UPDATE", [entryId, tenant.id]);
    if (!e) throw new HttpError(404, 'No such pay.');
    const { rowCount } = await c.query(
      `INSERT INTO balance_entries (tenant_id, staff_user_id, staff_name, kind, amount_cents, note, undoes, created_by, created_by_name)
       VALUES ($1::uuid, $2::uuid, $3::text, 'staff_pay_undo', $4::int, $5::text, $6::uuid, $7::uuid, $8::text)
       ON CONFLICT (undoes) DO NOTHING`,
      [tenant.id, e.staff_user_id, e.staff_name, -e.amount_cents, e.note, e.id, user.id, user.name || user.email]);
    if (!rowCount) throw new HttpError(409, 'That pay was already taken back.', 'UNDONE');
    return { staffId: e.staff_user_id };
  });
}

/** For the owner: who can be paid this way, each one's balance, and what was added lately. */
export async function staffPay(tenant) {
  const { rows: people } = await query(
    `SELECT u.id, u.tenant_id, u.name, u.email, u.role FROM staff_users u
      WHERE u.tenant_id = $1::uuid AND u.status = 'active'
        AND NOT EXISTS (SELECT 1 FROM stylists s WHERE s.tenant_id = u.tenant_id AND s.active AND ${stylistLoginSql('s', 'u')})
      ORDER BY u.name`,
    [tenant.id]);
  const { rows: entries } = await query(
    `SELECT e.id, e.staff_user_id, e.staff_name, e.amount_cents, e.note, e.created_at, e.created_by_name, (x.id IS NOT NULL) AS undone
       FROM balance_entries e LEFT JOIN balance_entries x ON x.undoes = e.id
      WHERE e.tenant_id = $1::uuid AND e.kind = 'staff_pay'
      ORDER BY e.created_at DESC, e.id LIMIT 60`,
    [tenant.id]);
  const out = [];
  for (const p of people) {
    if (isAgency(p) || isSalonDevice(p)) continue;
    const b = await ledgerBalance(p);
    out.push({ id: p.id, name: p.name, role: p.role, balanceCents: b.availableCents });
  }
  return {
    people: out,
    entries: entries.map((e) => ({
      id: e.id, staffId: e.staff_user_id, name: e.staff_name, amountCents: e.amount_cents, note: e.note || '',
      at: e.created_at, by: e.created_by_name, undone: e.undone,
    })),
  };
}
