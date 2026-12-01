/**
 * No-show and late-cancel fees, from the moment they are flagged (Task 9).
 *
 * Flagging only puts the fee up for review: a `pending_review` row that a
 * manager approves or waives later (Task 10, the second half of this file),
 * and only an approve talks to Stripe.
 *
 * The amount is always the one on the appointment's own policy snapshot
 * (appointments.policy, taken when the card was saved), never today's
 * setting: the guest agreed to that figure, and the salon may have changed
 * its fee since. A booking with no saved card, or no snapshot, has no
 * agreement behind it and is never flagged.
 *
 * The flagging functions take the caller's client and run inside the
 * caller's transaction, so the status change and its fee row commit together
 * or not at all. The review functions open their own.
 */
import { sendFeeFailedAlert } from './email.js';
import { hasColumn, query, transaction } from './db.js';
import { HttpError } from './http.js';
import { arrangementFrom, isLateCancel, noShowFlagOpen, policyFrom } from './noshow-policy.js';
import { stylistLoginSql } from './noshow-chairs.js';
import { chairOf, inChair, seesAll } from './scope.js';
import {
  StripeError, cancelPaymentIntent, chargeOffSession, cardFeesOn, getPaymentIntent, stripeReady,
} from './stripe.js';
import { tenantById } from './tenant.js';

/**
 * The policy the guest agreed to on this appointment, read as the active
 * policy is read (the same checks and the same window and grace defaults),
 * or null when there is no card or no usable snapshot. The snapshot's own
 * `on` is ignored: switching the policy off later does not undo an
 * agreement already made.
 */
export function agreedPolicy(appt) {
  if (!appt || !appt.card_pm_id) return null;
  const p = appt.policy && typeof appt.policy === 'object' ? appt.policy : null;
  return p ? policyFrom({ ...p, on: true }) : null;
}

/**
 * Only a visit still waiting for its guest becomes a no-show that owes a fee:
 * booked, nobody checked in. Marking anything else a no-show (a visit already
 * done, cancelled, or checked in) is the desk relabelling it, as it always
 * could, and owes nothing.
 */
const awaitingGuest = (appt) => appt.status === 'booked' && !appt.checked_in_at;

/**
 * A no-show on a visit with a card under a policy can be marked only once the
 * grace period has run: earlier, the guest may simply be running late, and
 * marking it would put a fee up for review that they never owed. Any other
 * visit, and any relabelling that owes no fee, is marked as it always was.
 * `appt` is the row as locked before the change.
 */
export function assertNoShowOpen(appt, now = new Date()) {
  const p = agreedPolicy(appt);
  if (p && awaitingGuest(appt) && !noShowFlagOpen(new Date(appt.starts_at), now, p)) {
    throw new HttpError(409, `A no-show can be marked ${p.graceMin} minutes after the start.`, 'NO_SHOW_EARLY');
  }
}

/** The stylist's pay arrangement as it stands now, kept on the fee so a later change does not rewrite this one. */
async function arrangementNow(db, stylistId) {
  if (!stylistId) return null;
  const { rows: [s] } = await db.query(
    `SELECT pay_type, stylist_pct, rent_cents, rent_period, to_char(rent_starts_on, 'YYYY-MM-DD') AS rent_starts_on
       FROM stylists WHERE id = $1::uuid`,
    [stylistId],
  );
  if (!s) return null;
  return arrangementFrom({
    payType: s.pay_type,
    stylistPct: s.stylist_pct == null ? null : Number(s.stylist_pct),
    rentCents: s.rent_cents,
    rentPeriod: s.rent_period,
    rentStartsOn: s.rent_starts_on,
  });
}

/**
 * Put a no-show or a late cancel up for review, at the fee the guest agreed
 * to. Returns the new row, or null when nothing is owed or the visit already
 * has a fee: one fee per visit (unique on appointment_id), and a second press
 * or a retried request must not replace the first.
 *
 * `appt` is the row as it was locked BEFORE the status change: whether a fee
 * is owed depends on what the visit was, not what it has just become. Owed:
 *   - no_show: from booked with nobody checked in, after the grace;
 *   - late_cancel: from booked, before the start, inside the window (the
 *     guest page's own rule, lateCancelFeeCents). After the start a cancel
 *     is the desk tidying up, and a no-show is how a missed visit is marked.
 * Every other change (relabelling a done, cancelled or checked-in visit)
 * owes nothing and still goes through, as it always did.
 *
 * Moves never come here: a late reschedule is not a late cancel (Luis,
 * 2026-11-23).
 */
export async function flagFee(db, tenant, appt, kind, { userId = null, via, now = new Date() } = {}) {
  if (kind !== 'no_show' && kind !== 'late_cancel') throw new Error(`Unknown fee kind: ${kind}`);
  if (!['staff', 'guest', 'karen'].includes(via)) throw new Error(`Unknown fee channel: ${via}`);
  const p = agreedPolicy(appt);
  if (!p) return null;
  const starts = new Date(appt.starts_at);
  if (kind === 'no_show' && !(awaitingGuest(appt) && noShowFlagOpen(starts, now, p))) return null;
  if (kind === 'late_cancel'
    && !(appt.status === 'booked' && starts.getTime() > now.getTime() && isLateCancel(starts, now, p))) return null;
  const tenantId = tenant?.id || appt.tenant_id;
  if (appt.tenant_id && tenantId !== appt.tenant_id) throw new Error('That appointment belongs to another salon.');
  const arrangement = await arrangementNow(db, appt.stylist_id);
  const { rows: [fee] } = await db.query(
    `INSERT INTO fee_charges (tenant_id, appointment_id, stylist_id, kind, amount_cents, status,
                              arrangement, flagged_by, flagged_via, flagged_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::int, 'pending_review',
             $6::jsonb, $7::uuid, $8::text, now())
     ON CONFLICT (appointment_id) DO NOTHING
     RETURNING *`,
    [tenantId, appt.id, appt.stylist_id || null, kind, p.feeCents,
      arrangement ? JSON.stringify(arrangement) : null, userId, via],
  );
  return fee || null;
}

/**
 * A no-show undone or a cancel reopened: the fee that was waiting for review
 * goes. It is deleted rather than marked waived because nothing happened to
 * it (never approved, never sent to Stripe) and a row left behind would do
 * harm: the appointment could never be deleted (ON DELETE RESTRICT), and a
 * real no-show later on the same visit could not be flagged (one fee per
 * visit). A fee anyone has acted on (charging, paid, failed, refunded,
 * waived) is money history and is never touched here.
 */
export async function dropPendingFee(db, appointmentId) {
  if (!await feesExist(db)) return 0;
  const { rowCount } = await db.query(
    `DELETE FROM fee_charges
      WHERE appointment_id = $1::uuid AND status = 'pending_review'
        AND payment_intent_id IS NULL AND attempts = 0`,
    [appointmentId],
  );
  return rowCount;
}

/** Whether the visit has a fee of any kind or state (each one blocks deleting it). */
export async function hasFee(db, appointmentId) {
  if (!await feesExist(db)) return false;
  const { rows } = await db.query('SELECT 1 FROM fee_charges WHERE appointment_id = $1::uuid LIMIT 1', [appointmentId]);
  return rows.length > 0;
}

// A database that has not had 065 has no fees, and asking the missing table
// would abort the caller's transaction.
const feesExist = (db) => hasColumn('fee_charges', 'appointment_id', db);

const FEE_STATUS = {
  pending_review: 'fee_pending',
  charging: 'fee_pending',
  waived: 'fee_waived',
  succeeded: 'fee_paid',
  // Still paid while the bank looks at it; the fee's own status says disputed.
  disputed: 'fee_paid',
  failed: 'fee_failed',
  // The card needs the guest's bank to approve: as good as failed until they do.
  requires_action: 'fee_failed',
  refunded: 'fee_refunded',
  // A lost dispute gives the money back, as a refund does.
  dispute_lost: 'fee_refunded',
};

/**
 * What the ticket says about payment. `not_tracked` only when the visit has
 * no policy and no card at all, so every visit booked before card on file
 * (and every visit at a salon with the policy off) reads as it always did.
 * The card is its brand and last 4 only, never Stripe's id.
 */
export function ticketPayment(appt, fee, now = new Date()) {
  const card = appt.card_pm_id ? { brand: appt.card_brand || null, last4: appt.card_last4 || null } : null;
  if (fee) {
    return {
      status: FEE_STATUS[fee.status] || 'fee_pending',
      card,
      fee: { id: fee.id, kind: fee.kind, amountCents: fee.amount_cents, status: fee.status, error: fee.error || null },
    };
  }
  if (card) return { status: 'card_saved', card, fee: null };
  // Only while the time is really still held: a hold that ran out (released
  // or about to be) or a visit since cancelled is not waiting for anything.
  if (appt.status === 'booked' && appt.hold_until && new Date(appt.hold_until).getTime() > now.getTime()) {
    return { status: 'awaiting_card', card: null, fee: null };
  }
  return { status: 'not_tracked', card: null, fee: null };
}

/**
 * The fee a PaymentIntent belongs to, locked (FOR UPDATE) when the caller is
 * in a transaction, or null. Every Stripe event about a fee's payment finds
 * it here, so the rule is written once.
 *
 * First by the PaymentIntent's id, which the approve stores from Stripe's
 * reply. When that reply never came back (a timeout, a dropped connection)
 * or has not yet (the event beat it), by the metadata the approve gave the
 * charge: the fee's id and salon, and the attempt, while that attempt is
 * still being charged and holds no other PaymentIntent. The attempt is what
 * keeps a late event from an earlier attempt off the one now being charged:
 * Try again lets the old PaymentIntent go, so its events find nothing. A fee
 * found that way keeps the PaymentIntent's id from then on.
 *
 * `statuses` are the states the metadata may find a fee in: still charging
 * for a failure (markFee), and also failed or requires_action for a success,
 * whose money has arrived on that very attempt (a refusal answered with no
 * PaymentIntent id leaves the fee failed with none stored).
 */
export async function feeForIntent(db, pi, { statuses = ['charging'] } = {}) {
  if (!pi?.id || typeof pi.id !== 'string') return null;
  const { rows: [byId] } = await db.query(
    'SELECT * FROM fee_charges WHERE payment_intent_id = $1::text FOR UPDATE', [pi.id]);
  if (byId) return byId;
  const meta = intentMetadata(pi);
  if (!meta) return null;
  const { rows: [byMeta] } = await db.query(
    `UPDATE fee_charges SET payment_intent_id = $1::text
      WHERE id = $2::uuid AND tenant_id = $3::uuid AND attempts = $4::int AND status = ANY($5::text[])
        AND (payment_intent_id IS NULL OR payment_intent_id = $1::text)
      RETURNING *`,
    [pi.id, meta.fee, meta.tenant, meta.attempt, statuses],
  );
  return byMeta || null;
}

/**
 * The fee, salon and attempt the approve put on a PaymentIntent, checked as
 * the app writes them (two uuids, a whole number), or null: metadata of any
 * other shape is not the app's and finds nothing.
 */
export function intentMetadata(pi) {
  const meta = pi?.metadata || {};
  const attempt = /^\d{1,9}$/.test(String(meta.attempt ?? '')) ? Number(meta.attempt) : null;
  if (!UUID.test(String(meta.fee || '')) || !UUID.test(String(meta.tenant || '')) || attempt === null) return null;
  return { fee: meta.fee, tenant: meta.tenant, attempt };
}

// ── Review: approve, waive, Try again (Task 10) ─────────────────────────

/**
 * Who decides a fee: the stylist whose client it is, alone (Luis,
 * 2026-12-01: "stylist alone"; it replaces his 2026-11-23 rule of owner,
 * admins and managers). They confirm the no-show and approve or waive the
 * charge; never anyone else, the owner included, who still sees every fee.
 * Their chair is stylistLoginSql's (noshow-chairs.js): linked to the login,
 * or matched by first name to an owner or admin login, as Dina's chair is. A chair with no login has
 * no fee to decide (policyFor covers none). Refunds are not a decision about
 * a no-show and stay the owner's and admins' (settlement.js).
 */
/**
 * A fee nobody can decide any more: its visit's chair has no login of its
 * own (stylistLoginSql), as when the stylist left (removing them deletes the
 * login and switches the chair off). Without a way out it would wait
 * forever, so the owner or an admin may waive it, which charges nothing;
 * they still never approve it (review, 2026-12-02).
 */
const ORPHAN_SQL = `NOT EXISTS (SELECT 1 FROM stylists ds JOIN staff_users du ON du.tenant_id = ds.tenant_id
                                 WHERE ds.id = a.stylist_id AND ${stylistLoginSql('ds', 'du')})`;

export async function decidingChairIds(db, user) {
  if (!user?.id) return [];
  const { rows } = await db.query(
    `SELECT s.id FROM stylists s JOIN staff_users u ON u.id = $1::uuid
      WHERE s.tenant_id = $2::uuid AND ${stylistLoginSql('s', 'u')}`,
    [user.id, user.tenant_id],
  );
  return rows.map((x) => String(x.id));
}

// A fee waiting for a person: never decided, or tried and refused.
const NEEDS_DECISION = ['pending_review', 'failed', 'requires_action'];
const DECIDED = ['charging', 'succeeded', 'waived', 'refunded', 'disputed', 'dispute_lost'];
const RETRYABLE = ['failed', 'requires_action'];
// What the visit must still be for its fee to be owed.
const OWED_WHEN = { no_show: 'no_show', late_cancel: 'cancelled' };

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Not a 400: a fee the person cannot see and one that does not exist read the same.
const notFound = () => new HttpError(404, 'No such fee.');

/**
 * The fees this person may see, in the list's shape. Scoped by the
 * appointment's own stylist, the chair the visit was booked into, which is
 * the same rule as Appt. Book. `chair` null is everyone (the owner).
 */
async function feeList(db, tenantId, chair, { id = null, statuses = null, newestFirst = false, deciding = [], orphanWaiver = false } = {}) {
  const { rows } = await db.query(
    `SELECT f.id, a.ref, a.stylist_id, ${ORPHAN_SQL} AS orphan, COALESCE(NULLIF(c.name, ''), a.guest_name) AS client, s.name AS stylist,
            f.kind, f.amount_cents, f.status, f.flagged_at, f.flagged_via, u.name AS flagged_by_name, f.error,
            f.refunded_cents
       FROM fee_charges f
       JOIN appointments a ON a.id = f.appointment_id
       LEFT JOIN contacts c ON c.id = a.contact_id
       LEFT JOIN stylists s ON s.id = a.stylist_id
       LEFT JOIN staff_users u ON u.id = f.flagged_by
      WHERE f.tenant_id = $1::uuid
        AND ($2::uuid[] IS NULL OR a.stylist_id = ANY($2::uuid[]))
        AND ($3::uuid IS NULL OR f.id = $3::uuid)
        AND ($4::text[] IS NULL OR f.status = ANY($4::text[]))
      ORDER BY ${newestFirst ? 'COALESCE(f.decided_at, f.flagged_at) DESC' : 'f.flagged_at ASC'}, f.id
      LIMIT 200`,
    [tenantId, chair ? chair.ids : null, id, statuses],
  );
  return rows.map((r) => ({
    id: r.id,
    ref: r.ref,
    client: r.client,
    stylist: r.stylist,
    kind: r.kind,
    amountCents: r.amount_cents,
    refundedCents: r.refunded_cents,
    status: r.status,
    flaggedAt: r.flagged_at,
    // The person who marked it; a guest's own late cancel, or Karen, has none.
    flaggedBy: r.flagged_by_name || ({ karen: 'Karen', guest: 'Client' }[r.flagged_via] || null),
    error: r.error,
    // Whether this person may approve, waive or try it again: theirs to decide.
    canDecide: deciding.includes(String(r.stylist_id)),
    // Waive only: theirs, or one nobody can decide any more for the owner or
    // an admin (the stylist left, so their chair has no login).
    canWaive: deciding.includes(String(r.stylist_id)) || (orphanWaiver && r.orphan),
  }));
}

/**
 * `pending`: every fee waiting for a decision (never decided, or tried and
 * refused, which needs Try again or a waive), oldest first, so the longest
 * waiting is on top. `recent`: the rest, newest decision first.
 *
 * Anyone signed in may ask, within their own chair, as with appointments:
 * the owner sees every fee, a stylist the fees on their own clients, and a
 * team member with no chair none. Each row says whether this person decides
 * it (`canDecide`: their own client's, decidingChairIds).
 */
export async function listFees(tenant, user, which) {
  if (!await feesExist()) return [];
  const chair = await chairOf(user);
  if (chair && !chair.ids.length) return [];
  const pending = which !== 'recent';
  const deciding = await decidingChairIds({ query }, user);
  return feeList({ query }, tenant.id, chair, {
    statuses: pending ? NEEDS_DECISION : DECIDED, newestFirst: !pending, deciding, orphanWaiver: seesAll(user),
  });
}

/** One fee in the list's shape, or 404 when it is not this person's to see. */
export async function getFee(tenant, user, feeId) {
  if (!UUID.test(String(feeId || '')) || !await feesExist()) throw notFound();
  const chair = await chairOf(user);
  if (chair && !chair.ids.length) throw notFound();
  const [fee] = await feeList({ query }, tenant.id, chair, {
    id: feeId, deciding: await decidingChairIds({ query }, user), orphanWaiver: seesAll(user),
  });
  if (!fee) throw notFound();
  return fee;
}

/**
 * Locks the visit and then its fee, and checks the person may act on it.
 * The visit first because that is the order every cancel, no-show and
 * reopen takes (they lock the appointment and then write its fee): taking
 * them the other way round here could deadlock against a reopen.
 */
async function lockFee(db, tenant, user, feeId, { waive = false } = {}) {
  if (!UUID.test(String(feeId || ''))) throw notFound();
  const chair = await chairOf(user, db);
  const { rows: [peek] } = await db.query(
    'SELECT appointment_id FROM fee_charges WHERE id = $1::uuid AND tenant_id = $2::uuid', [feeId, tenant.id]);
  if (!peek) throw notFound();
  const { rows: [appt] } = await db.query(
    `SELECT a.id, a.ref, a.status, a.stylist_id, a.card_pm_id, to_jsonb(a) ->> 'card_customer_id' AS card_customer_id
       FROM appointments a
      WHERE a.id = $1::uuid AND a.tenant_id = $2::uuid
        FOR UPDATE OF a`,
    [peek.appointment_id, tenant.id],
  );
  // A manager with no chair is in no chair: inChair is false for every visit.
  if (!appt || !inChair(chair, appt.stylist_id)) throw notFound();
  // Seen is not decided: only the stylist whose client it is (decidingChairIds).
  if (!(await decidingChairIds(db, user)).includes(String(appt.stylist_id))) {
    // The one exception: waiving, by the owner or an admin, a fee nobody
    // can decide any more (ORPHAN_SQL).
    const { rows: [o] } = waive && seesAll(user)
      ? await db.query(`SELECT ${ORPHAN_SQL} AS orphan FROM appointments a WHERE a.id = $1::uuid`, [appt.id])
      : { rows: [] };
    if (!o?.orphan) throw new HttpError(403, 'Only the stylist whose client it is can decide this fee.', 'NOT_YOUR_FEE');
  }
  const { rows: [fee] } = await db.query('SELECT * FROM fee_charges WHERE id = $1::uuid FOR UPDATE', [feeId]);
  if (!fee || fee.appointment_id !== appt.id) throw notFound();
  return { fee, appt };
}

const STATUS_WORDS = {
  charging: 'is already being charged',
  succeeded: 'has been paid',
  waived: 'was waived',
  refunded: 'was refunded',
  disputed: 'is disputed',
  dispute_lost: 'was refunded after a dispute',
  pending_review: 'has not been tried yet',
  failed: 'did not go through: use Try again',
  requires_action: 'did not go through: use Try again',
};
const refuseStatus = (fee) => new HttpError(409, `This fee ${STATUS_WORDS[fee.status] || 'cannot be changed now'}.`, 'FEE_STATE');

/**
 * The approve's own reading of a refusal: definiteRefusal, and also Stripe
 * refusing the request itself before doing anything (401 a key it will not
 * take, 403 a key not allowed this, 429 too many requests). None of those
 * charged anything, so the fee is failed with words a person can act on, not
 * left charging for ever.
 */
export function approveRefusal(err) {
  if (definiteRefusal(err)) return true;
  return err instanceof StripeError && err.type !== 'idempotency_error' && [401, 403, 429].includes(err.status);
}
const REFUSED_WORDS = {
  401: "Stripe did not accept the app's access, so nothing was charged. Check the Stripe connection, then use Try again.",
  403: 'Stripe did not allow this charge, so nothing was charged. Check the Stripe connection, then use Try again.',
  429: 'Stripe was busy and did not charge the card. Use Try again in a minute.',
};

// Stripe answered and said no: the money certainly did not move. Card errors
// (402), and requests it refused outright (a card no longer attached, 400 or
// 404). No key at all means no request ever left. Anything else (a timeout,
// a dropped connection, a 5xx, a 409 on the idempotency key) leaves the
// charge's fate unknown.
export function definiteRefusal(err) {
  if (!(err instanceof StripeError)) return false;
  // A key Stripe will not match to this request says nothing about whether
  // the first request with it went through.
  if (err.type === 'idempotency_error') return false;
  return err.type === 'card_error' || [400, 402, 404].includes(err.status) || err.code === 'not_configured';
}

/**
 * Lets go of an earlier attempt's PaymentIntent that is still waiting on the
 * guest (their bank asked them to approve it, or the card was refused and a
 * new one could be added), so a fee tried again or waived cannot also be
 * paid on it later. Only those two states: one that succeeded or is
 * processing is money that moved, and cancelling is not how to undo it.
 * Never throws: a cancel that fails is logged and the retry or waive goes on.
 */
async function cancelOpenIntent(piId) {
  // stripeReady, not cardFeesOn: letting an old payment go is safe whenever
  // a key can reach Stripe, even with card fees switched off since.
  if (!piId || !stripeReady()) return;
  try {
    const pi = await getPaymentIntent(piId);
    if (pi?.status === 'requires_action' || pi?.status === 'requires_payment_method') await cancelPaymentIntent(piId);
  } catch (err) {
    console.error('fee: earlier payment not cancelled', piId, err.message);
  }
}

/**
 * Approve a fee (or Try again, `retry`), then charge it.
 *
 * In one transaction, under lock: the fee must be pending_review (approve)
 * or failed/requires_action (Try again), and the visit must still be what
 * made the fee owed (a no-show still a no-show, a late cancel still
 * cancelled: a visit reopened since owes nothing, and a failed fee survives
 * a reopen). It then becomes `charging`, with who decided and when, and its
 * attempt counted. That status is what makes two presses at once one charge:
 * the second waits on the lock, then finds it charging and is refused.
 *
 * The charge goes after the commit, never inside it: a Stripe call can take
 * seconds, and a held lock would block the desk on that visit meanwhile. It
 * goes only to the card saved on this appointment, with the customer it was
 * saved under, never the client's newest card, for the amount on the fee
 * row, which came from the guest's own agreement. The idempotency key
 * carries the attempt, so Try again is a new charge and a resent request is
 * the same one.
 */
export async function approveFee(tenant, user, feeId, { retry = false } = {}) {
  if (!await feesExist()) throw notFound();
  if (!cardFeesOn()) throw new HttpError(503, 'Card charges are not switched on yet.', 'STRIPE_OFF');
  const { fee, appt, oldPi } = await transaction(async (db) => {
    const locked = await lockFee(db, tenant, user, feeId);
    const { fee: f, appt: a } = locked;
    if (!(retry ? RETRYABLE : ['pending_review']).includes(f.status)) throw refuseStatus(f);
    if (a.status !== OWED_WHEN[f.kind]) {
      throw new HttpError(409, f.kind === 'no_show'
        ? 'This visit is no longer marked a no-show, so there is no fee to charge. Waive it instead.'
        : 'This visit is no longer cancelled, so there is no fee to charge. Waive it instead.', 'FEE_NOT_OWED');
    }
    if (!a.card_pm_id) {
      throw new HttpError(409, 'There is no card saved on this appointment, so the fee cannot be charged.', 'NO_CARD');
    }
    // The customer the card was saved under, kept on the appointment. The
    // contact's own may have changed since (a relink, a merge), and Stripe
    // refuses a card with a customer it does not belong to, or worse, the
    // fee would go against somebody else's record. Without it, nobody guesses.
    if (!a.card_customer_id) {
      throw new HttpError(409, "This appointment's card was saved before the app kept whose card it is, so the fee cannot be charged here. Charge it in Stripe, or waive it.", 'NO_CARD_CUSTOMER');
    }
    // The old attempt's PaymentIntent is let go here: its late events must
    // not land on this attempt, and markFee finds a fee by that id.
    const { rows: [row] } = await db.query(
      `UPDATE fee_charges SET status = 'charging', decided_by = $2::uuid, decided_at = now(),
              attempts = attempts + 1, error = NULL, payment_intent_id = NULL
        WHERE id = $1::uuid RETURNING *`,
      [f.id, user.id],
    );
    return { fee: row, appt: a, oldPi: f.payment_intent_id };
  });
  if (retry) await cancelOpenIntent(oldPi);

  let outcome;
  try {
    const pi = await chargeOffSession({
      customer: appt.card_customer_id,
      paymentMethod: appt.card_pm_id,
      amountCents: fee.amount_cents,
      group: `booking_${appt.id}`,
      // `attempt` lets the webhook find this fee when the reply carrying the
      // PaymentIntent's id is lost, and only for this attempt (markFee).
      metadata: {
        fee: fee.id, booking: appt.id, stylist: fee.stylist_id || appt.stylist_id, tenant: tenant.id, attempt: fee.attempts,
      },
      idempotencyKey: `fee-${fee.id}-a${fee.attempts}`,
    });
    const error = pi?.last_payment_error?.message || pi?.last_payment_error?.code || null;
    if (pi?.status === 'requires_action') {
      outcome = { status: 'requires_action', pi: pi.id, error: error || 'The card needs the client to approve the payment.' };
    } else if (pi?.status === 'requires_payment_method' || pi?.status === 'canceled') {
      outcome = { status: 'failed', pi: pi.id, error: error || 'The card was not charged.' };
    } else {
      // succeeded or processing: the fee stays charging until Stripe's webhook
      // says the money arrived (Task 11 settles it and pays the split).
      outcome = { status: 'charging', pi: pi?.id || null };
    }
  } catch (err) {
    if (approveRefusal(err)) {
      outcome = {
        status: err.code === 'authentication_required' ? 'requires_action' : 'failed',
        pi: err.paymentIntentId || null,
        error: definiteRefusal(err) ? err.message : REFUSED_WORDS[err.status],
      };
    } else {
      // The charge may have gone through: left charging, with Stripe's id if
      // it gave one, so nothing can charge it again. Stripe's webhook for the
      // PaymentIntent (Task 11), or a look in Stripe's dashboard, settles it.
      console.error('fee charge: no clear answer from Stripe', fee.id, err.message);
      outcome = { status: 'charging', pi: err instanceof StripeError ? err.paymentIntentId : null };
    }
  }

  // Only this attempt's row, and only while it is still charging: the
  // webhook may have marked it already, and a later attempt must not be
  // written over by an earlier one's reply.
  await query(
    `UPDATE fee_charges
        SET payment_intent_id = COALESCE(payment_intent_id, $3::text),
            error = CASE WHEN status = 'charging' AND $4::text <> 'charging' THEN $5::text ELSE error END,
            status = CASE WHEN status = 'charging' THEN $4::text ELSE status END
      WHERE id = $1::uuid AND attempts = $2::int`,
    [fee.id, fee.attempts, outcome.pi, outcome.status, outcome.error || null],
  );
  if (outcome.status !== 'charging') await alertFeeFailed(fee.id, tenant);
  return getFee(tenant, user, fee.id);
}

/**
 * Waive a fee: the salon decides not to charge it. Only from a state where
 * no money is moving or has moved (waiting, or tried and refused). It
 * charges nothing; the only Stripe call is cancelling a refused attempt's
 * PaymentIntent that still waits on the guest, so it cannot be paid later.
 */
export async function waiveFee(tenant, user, feeId) {
  if (!await feesExist()) throw notFound();
  const { id, pi } = await transaction(async (db) => {
    const { fee } = await lockFee(db, tenant, user, feeId, { waive: true });
    if (!NEEDS_DECISION.includes(fee.status)) throw refuseStatus(fee);
    await db.query(
      `UPDATE fee_charges SET status = 'waived', decided_by = $2::uuid, decided_at = now() WHERE id = $1::uuid`,
      [fee.id, user.id],
    );
    return { id: fee.id, pi: fee.payment_intent_id };
  });
  await cancelOpenIntent(pi);
  return getFee(tenant, user, id);
}

/**
 * Tells the salon's inbox that a fee did not go through, once per attempt.
 *
 * A failure can be heard twice: from the approve's own reply and from
 * Stripe's webhook, in either order. Each calls this, and only the one whose
 * UPDATE claims `alerted_attempt` for the current attempt sends: the claim
 * is a single guarded statement, so two at once cannot both win. A new
 * attempt (Try again) that fails can alert again.
 *
 * Never throws: an alert that cannot go must not undo the fee's state or
 * fail Stripe's webhook (which would only make Stripe send it again). A send
 * that fails gives the claim back, so the other path may still send it.
 */
export async function alertFeeFailed(feeId, tenant = null) {
  let claim = null;
  try {
    const { rows: [f] } = await query(
      `UPDATE fee_charges SET alerted_attempt = attempts
        WHERE id = $1::uuid AND status IN ('failed', 'requires_action')
          AND alerted_attempt IS DISTINCT FROM attempts
        RETURNING id, tenant_id, appointment_id, kind, amount_cents, status, error, attempts`,
      [feeId],
    );
    if (!f) return false;
    claim = f;
    const { rows: [d] } = await query(
      `SELECT a.ref, COALESCE(NULLIF(c.name, ''), a.guest_name) AS client, s.name AS stylist
         FROM appointments a
         LEFT JOIN contacts c ON c.id = a.contact_id
         LEFT JOIN stylists s ON s.id = a.stylist_id
        WHERE a.id = $1::uuid`,
      [f.appointment_id],
    );
    const salon = tenant && tenant.id === f.tenant_id ? tenant : await tenantById(f.tenant_id);
    // Only the visit and Stripe's reason: never the card's brand or last 4.
    await sendFeeFailedAlert({
      ref: d?.ref || '', client: d?.client, stylist: d?.stylist, kind: f.kind,
      amountCents: f.amount_cents, status: f.status, message: f.error,
    }, salon || {});
    return true;
  } catch (err) {
    console.error('fee alert not sent', feeId, err.message);
    if (claim) {
      await query('UPDATE fee_charges SET alerted_attempt = NULL WHERE id = $1::uuid AND alerted_attempt = $2::int',
        [claim.id, claim.attempts]).catch(() => {});
    }
    return false;
  }
}
