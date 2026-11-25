/**
 * No-show and late-cancel fees, from the moment they are flagged (Task 9).
 *
 * Flagging only puts the fee up for review: a `pending_review` row that a
 * manager approves or waives later. Nothing here talks to Stripe.
 *
 * The amount is always the one on the appointment's own policy snapshot
 * (appointments.policy, taken when the card was saved), never today's
 * setting: the guest agreed to that figure, and the salon may have changed
 * its fee since. A booking with no saved card, or no snapshot, has no
 * agreement behind it and is never flagged.
 *
 * Every function takes the caller's client and runs inside the caller's
 * transaction, so the status change and its fee row commit together or not
 * at all.
 */
import { hasColumn } from './db.js';
import { HttpError } from './http.js';
import { arrangementFrom, isLateCancel, noShowFlagOpen, policyFrom } from './noshow-policy.js';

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
export function ticketPayment(appt, fee) {
  const card = appt.card_pm_id ? { brand: appt.card_brand || null, last4: appt.card_last4 || null } : null;
  if (fee) {
    return {
      status: FEE_STATUS[fee.status] || 'fee_pending',
      card,
      fee: { id: fee.id, kind: fee.kind, amountCents: fee.amount_cents, status: fee.status, error: fee.error || null },
    };
  }
  if (card) return { status: 'card_saved', card, fee: null };
  if (appt.policy || appt.hold_until) return { status: 'awaiting_card', card: null, fee: null };
  return { status: 'not_tracked', card: null, fee: null };
}
