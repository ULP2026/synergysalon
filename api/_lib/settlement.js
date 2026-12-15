/**
 * What happens once a no-show fee's money moves (card on file): a fee that
 * succeeded is split by the stylist's arrangement and paid out, booth rent
 * first; a refund or a lost dispute takes the split back. Stripe's webhook
 * calls settleFee, onRefund and onDispute for their events, and the console's
 * Refund and Resend call refundFee and resendFee. This file is their one home.
 *
 * Exactly once, however often Stripe sends an event:
 *   - The split is decided and written in one transaction that holds the fee
 *     row: the transfer rows (each sent later with the key fee-<id>-<kind>),
 *     the rent holdback (unique per fee), the platform payoff (unique per
 *     fee), and Stripe's fee on the fee row. stripe_fee_cents being set is
 *     what says the split is written, so a second run writes nothing.
 *   - Only then do the transfers go, again under the fee's lock, and each row
 *     records its transfer id as it goes. A later run sends only the rows
 *     still unsent, with the same keys, so Stripe returns the transfer it
 *     already made instead of a second one. A transfer that fails makes the
 *     handler throw: the webhook answers 500 and Stripe's retry finishes it.
 *   - Refunds carry keys made from the fee's own figures, and the fee's lock
 *     is held while they go, so the webhook for a refund the console made
 *     waits for it and then finds nothing left to book.
 *   - Taking shares back is booked with the refund or the lost dispute
 *     (reversed_cents) and settled with Stripe after it commits, one share
 *     at a time in its own transaction (settleReversals): Stripe is asked
 *     first what it has already taken back on that transfer, only what is
 *     still owed is reversed, and each result is kept as it comes. A share
 *     Stripe refuses to give back never undoes the guest's refund: what is
 *     still owed is written down against whoever holds it, and the salon is
 *     told once.
 *
 * Money is integer cents throughout and the split is splitCharge's alone,
 * from the arrangement kept on the fee when it was flagged (a later change
 * of arrangement is for later fees). The platform's part never moves.
 *
 * Every ledger row written here is tagged with the rent accrual whose
 * [period_start, period_end) holds the day the charge was made, else the
 * latest accrual. periodStartFor is not used: right after a schedule change
 * it can name a period nobody accrued, and the statement would then show
 * the rent as withheld from no period at all.
 */
import { query, transaction } from './db.js';
import { sendFeePaidAlert, sendPayoutCheckAlert, sendReversalRefusedAlert } from './email.js';
import {
  UUID, definiteRefusal, feeForIntent, getFee, intentMetadata,
} from './fees.js';
import { HttpError } from './http.js';
import { paySettingsFrom } from './noshow-policy.js';
import { accrueRent, ledgerDue, salonToday } from './rent.js';
import { seesAll } from './scope.js';
import { reversalsFor, splitCharge } from './split.js';
import {
  StripeError, createTransfer, splitsOn, getCharge, getDispute, getPaymentIntent, getTransfer, listTransfers, refundCharge,
  reverseTransfer,
} from './stripe.js';
import { tenantById } from './tenant.js';

// While the bank looks at a charge, or once it has taken the money back,
// nothing more is paid out of it.
const FROZEN = ['disputed', 'dispute_lost'];
// A fee whose payment is still being made. A success moves any of them to
// succeeded: a refused card can still be approved by the guest's bank later,
// on the same PaymentIntent.
const PAYING = ['charging', 'failed', 'requires_action'];
// A guest was charged and nothing can be paid out of it without a person:
// the fee had been waived (or never approved), the money came on an attempt
// that is no longer the one in play, or the charge does not match the fee.
// The salon is alerted once, and the code stays on the fee until a person
// acts, whatever the split writes later.
const NEEDS_PERSON = ['paid_after_waive', 'stale_attempt_paid', 'charge_mismatch'];
// The error codes the payouts own on a fee, which they may replace.
const PAYOUT_ERRORS = [null, 'payout_pending', 'payout_failed', 'payout_unknown'];

const SHARE_WORDS = { stylist: "stylist's share", salon: "salon's share", booth_rent: 'booth rent' };
const dollars = (cents) => `$${(cents / 100).toFixed(2)}`;

/** The salon's clock, its own Stripe account (where its share goes) and its pay settings. */
export async function salonOf(c, tenantId) {
  const { rows: [t] } = await c.query(
    `SELECT t.timezone, to_jsonb(t) ->> 'stripe_account_id' AS account, to_jsonb(t) -> 'pay_settings' AS pay
       FROM tenants t WHERE t.id = $1::uuid`,
    [tenantId],
  );
  return { timeZone: t?.timezone || 'UTC', account: t?.account || null, pay: paySettingsFrom(t?.pay) };
}

/**
 * The stylist's rent schedule and their Express account, through their
 * login. Locked, so two fees settling at once for one stylist cannot both
 * read the same rent as due and withhold it twice.
 */
export async function stylistOf(c, stylistId) {
  const { rows: [s] } = await c.query(
    `SELECT s.id, s.tenant_id, s.pay_type, s.rent_cents, s.rent_period,
            to_char(s.rent_starts_on, 'YYYY-MM-DD') AS rent_starts_on,
            to_char(s.rent_accrues_from, 'YYYY-MM-DD') AS rent_accrues_from,
            u.stripe_account_id AS account
       FROM stylists s LEFT JOIN staff_users u ON u.id = s.staff_user_id
      WHERE s.id = $1::uuid
        FOR UPDATE OF s`,
    [stylistId],
  );
  return s || null;
}

/** The accrual holding `day` (YYYY-MM-DD), else the latest one, else null (a stylist who never owed rent). */
export async function periodFor(c, stylistId, day) {
  const { rows: [r] } = await c.query(
    `SELECT to_char(period_start, 'YYYY-MM-DD') AS p FROM holdback_ledger
      WHERE stylist_id = $1::uuid AND kind = 'accrual'
      ORDER BY (period_start <= $2::date AND period_end > $2::date) DESC, period_start DESC
      LIMIT 1`,
    [stylistId, day],
  );
  return r ? r.p : null;
}

/** The day the fee's charge was made, on the salon's clock. */
const chargeDay = (fee, timeZone) => salonToday(fee.charged_at ? new Date(fee.charged_at) : new Date(), timeZone);

const addLedger = (c, fee, owedTo, kind, cents, period) => c.query(
  `INSERT INTO holdback_ledger (tenant_id, stylist_id, owed_to, kind, period_start, amount_cents, fee_charge_id)
   VALUES ($1::uuid, $2::uuid, $3::text, $4::text, $5::date, $6::int, $7::uuid)`,
  [fee.tenant_id, fee.stylist_id, owedTo, kind, period, cents, fee.id],
);

/** What this fee's split kept on the platform towards a refund fee the stylist owed, and how much of it is owed again. */
async function platformKept(c, feeId) {
  const { rows: [r] } = await c.query(
    `SELECT coalesce(-sum(amount_cents) FILTER (WHERE kind = 'refund_fee' AND amount_cents < 0), 0)::int AS kept,
            coalesce(sum(amount_cents) FILTER (WHERE kind = 'restore' AND owed_to = 'platform'), 0)::int AS restored
       FROM holdback_ledger WHERE fee_charge_id = $1::uuid`,
    [feeId],
  );
  return { kept: r.kept, restored: r.restored };
}

// A share whose outcome is still unknown once Stripe has been asked (its
// request still running there, or Stripe out of reach): it may have gone,
// so its amount cannot be changed under it. Every other unsent share (never
// started, refused, or one Stripe has with other figures, which a person
// handles) is simply owed for less by a refund.
const inFlight = (t) => Boolean(t.send_unknown) && !t.send_mismatch && !t.transfer_id && t.amount_cents > t.reversed_cents;
const stillSending = () => new HttpError(409,
  'A payout from this fee is still being confirmed with Stripe. Try the refund again in a few minutes.', 'PAYOUT_IN_FLIGHT');

const lockFeeRow = async (c, where, params) => (await c.query(
  `SELECT * FROM fee_charges WHERE ${where} ORDER BY id LIMIT 1 FOR UPDATE`, params)).rows[0] || null;

// ── A guest charged with nothing to pay out ──────────────────────────────

/**
 * Marks the fee with what went wrong (in the caller's transaction) and
 * returns the alert to send once it commits.
 */
async function flagPaid(c, fee, pi, code) {
  console.error('fee paid with nothing to pay out', fee.id, pi.id, code);
  await c.query('UPDATE fee_charges SET error = $2::text WHERE id = $1::uuid', [fee.id, code]);
  return { result: code, alert: { feeId: fee.id, pi: pi.id, code } };
}

/**
 * Tells the salon's inbox, once for each PaymentIntent, whoever hears of it
 * first: the claim is one guarded UPDATE (alertFeeFailed's pattern), and a
 * send that fails gives it back. Never throws: the webhook must not fail
 * over an email.
 */
export async function alertFeePaid(feeId, piId, code) {
  let claimed = false;
  try {
    const { rows: [f] } = await query(
      `UPDATE fee_charges SET paid_alert_pi = $2::text
        WHERE id = $1::uuid AND paid_alert_pi IS DISTINCT FROM $2::text
        RETURNING tenant_id, appointment_id, kind, amount_cents`,
      [feeId, piId],
    );
    if (!f) return false;
    claimed = true;
    const { rows: [d] } = await query(
      `SELECT a.ref, COALESCE(NULLIF(c.name, ''), a.guest_name) AS client, s.name AS stylist
         FROM appointments a
         LEFT JOIN contacts c ON c.id = a.contact_id
         LEFT JOIN stylists s ON s.id = a.stylist_id
        WHERE a.id = $1::uuid`,
      [f.appointment_id],
    );
    await sendFeePaidAlert({
      ref: d?.ref || '', client: d?.client, stylist: d?.stylist, kind: f.kind, amountCents: f.amount_cents, code,
    }, (await tenantById(f.tenant_id)) || {});
    return true;
  } catch (err) {
    console.error('fee paid alert not sent', feeId, err.message);
    if (claimed) {
      await query('UPDATE fee_charges SET paid_alert_pi = NULL WHERE id = $1::uuid AND paid_alert_pi = $2::text',
        [feeId, piId]).catch(() => {});
    }
    return false;
  }
}

/** One of this app's fees by the metadata a PaymentIntent carries, whatever its attempt or state; locked. */
async function feeByMetadata(c, pi) {
  const meta = intentMetadata(pi);
  return meta ? lockFeeRow(c, 'id = $1::uuid AND tenant_id = $2::uuid', [meta.fee, meta.tenant]) : null;
}

const paidWhy = (fee) => (['waived', 'pending_review'].includes(fee.status) ? 'paid_after_waive' : 'stale_attempt_paid');

// ── Settling a fee that succeeded ────────────────────────────────────────

// Stripe works out what a charge cost a moment after it succeeds: in the
// sandbox run of 2026-11-27 (API 2026-11-18), payment_intent.succeeded came
// before the charge had its balance transaction on both charges made, so the
// fee sat on "Charging" until Stripe retried the event. The charge is read
// again a few times, a few seconds in all, before giving up; charge.updated
// (settleFromCharge) settles it when the figure arrives later still.
let feeReadWaits = [500, 1000, 2000];
export function setFeeReadWaitsForTests(waits) { feeReadWaits = waits || [500, 1000, 2000]; }

const hasFee = (charge) => Number.isInteger(charge?.balance_transaction?.fee);

/** The charge, read until Stripe says what it cost or the waits run out (then as last read). */
export async function chargeWithItsFee(chargeId) {
  let charge = await getCharge(chargeId);
  for (const ms of feeReadWaits) {
    if (hasFee(charge)) break;
    await new Promise((r) => setTimeout(r, ms));
    charge = await getCharge(chargeId);
  }
  return charge;
}

/**
 * charge.updated: Stripe has added the balance transaction to a charge. If
 * the charge belongs to a fee still waiting on that figure, settle it now,
 * through the PaymentIntent as Stripe has it (never the event's copy).
 * Settling twice is safe: a fee already settled answers 'settled'.
 */
export async function settleFromCharge(db, charge) {
  if (charge?.object !== 'charge' || typeof charge.id !== 'string') return 'ignored';
  if (charge.status !== 'succeeded' || !charge.balance_transaction) return 'ignored';
  const piId = typeof charge.payment_intent === 'string' ? charge.payment_intent : charge.payment_intent?.id;
  if (!piId) return 'ignored';
  const { rows: [waiting] } = await query(
    `SELECT id FROM fee_charges
      WHERE (payment_intent_id = $1::text OR charge_id = $2::text) AND stripe_fee_cents IS NULL
      LIMIT 1`,
    [piId, charge.id],
  );
  if (!waiting) return 'ignored';
  const pi = await getPaymentIntent(piId);
  if (pi?.status !== 'succeeded') return 'ignored';
  return settleFee(db, pi);
}

/**
 * payment_intent.succeeded for a no-show or late-cancel fee: split it and
 * pay it out. Returns what happened, for the webhook's reply.
 */
export async function settleFee(_db, pi) {
  if (!pi?.id) return 'ignored';
  const chargeId = typeof pi.latest_charge === 'string' ? pi.latest_charge : pi.latest_charge?.id;
  // The charge is read, waits and all, before the fee row is locked: holding
  // a transaction's connection across up to 3.5 s of Stripe calls and sleeps
  // is a poor use of a serverless Postgres pool (BossAI, 2026-12-01). Only
  // for a fee of ours still waiting on Stripe's figure, so an unrelated or
  // already settled event (or one from an earlier attempt) costs no Stripe
  // call: the same match as feeForIntent, unlocked. Inside the lock the fee
  // is found and checked again as before; this read is only Stripe's figure,
  // never a decision.
  const meta = intentMetadata(pi);
  const { rows: [waiting] } = chargeId ? await query(
    `SELECT id FROM fee_charges
      WHERE stripe_fee_cents IS NULL
        AND (payment_intent_id = $1::text
          OR (id = $2::uuid AND tenant_id = $3::uuid AND attempts = $4::int AND status = ANY($5::text[])
              AND payment_intent_id IS NULL))
      LIMIT 1`,
    [pi.id, meta?.fee ?? null, meta?.tenant ?? null, meta?.attempt ?? null, PAYING],
  ) : { rows: [] };
  const readFirst = waiting ? await chargeWithItsFee(chargeId) : null;
  const out = await transaction(async (c) => {
    const fee = await feeForIntent(c, pi, { statuses: PAYING });
    if (!fee) {
      // Not the attempt in play. If the metadata still names one of this
      // app's fees, a guest paid on an attempt nobody is waiting for.
      const other = await feeByMetadata(c, pi);
      return other ? flagPaid(c, other, pi, paidWhy(other)) : { result: 'ignored' };
    }
    // Written already: only what is still unsent goes, below.
    if (fee.stripe_fee_cents != null) return { result: 'settled', feeId: fee.id };
    if (!PAYING.includes(fee.status) && fee.status !== 'disputed') return flagPaid(c, fee, pi, paidWhy(fee));
    if (!chargeId) throw new Error('The payment has no charge yet.');
    // Stripe's own figure for what it took, never an estimate. Read above,
    // outside the lock; once more here (no waits) only if the fee became
    // ours to settle in between.
    const charge = readFirst ?? await getCharge(chargeId);
    const stripeFee = charge?.balance_transaction?.fee;
    if (!Number.isInteger(stripeFee) || stripeFee < 0) throw new Error('Stripe has not said what this charge cost yet.');
    const chargePi = typeof charge.payment_intent === 'string' ? charge.payment_intent : charge.payment_intent?.id;
    if (charge.amount !== fee.amount_cents || (charge.currency && charge.currency !== 'usd') || (chargePi && chargePi !== pi.id)) {
      // Not this fee's money as the fee knows it: paying it out would move
      // the wrong amount. Kept for a person, not retried (it would never
      // come right on its own).
      return flagPaid(c, fee, pi, 'charge_mismatch');
    }
    const chargedAt = Number.isInteger(charge.created) ? new Date(charge.created * 1000) : new Date();
    const markPaid = `status = CASE WHEN status = ANY($2::text[]) THEN 'succeeded' ELSE status END,
                      charge_id = $3::text, charged_at = $4::timestamptz`;
    // A code that needs a person stays until a person acts.
    const keepNeedsPerson = (p) => `error = CASE WHEN error = ANY($${p}::text[]) THEN error ELSE $${p + 1}::text END`;
    if (!splitsOn()) {
      // Stylist fee splits stay off until payouts are switched on (the
      // product owner, 2026-11-26): the charge is recorded exactly as above,
      // but no share, holdback or refund-fee payoff is written and nothing
      // is sent, so switching payouts on later never finds half-split fees.
      // The money stays on the platform; the fee says why.
      await c.query(`UPDATE fee_charges SET ${markPaid}, stripe_fee_cents = $5::int, ${keepNeedsPerson(6)} WHERE id = $1::uuid`,
        [fee.id, PAYING, chargeId, chargedAt.toISOString(), stripeFee, NEEDS_PERSON, 'payouts_off']);
      return { result: 'payouts_off' };
    }
    if (!fee.arrangement || !fee.stylist_id) {
      // No arrangement was set when the fee was flagged, so there is no rule
      // to split it by: nothing is sent, the money stays on the platform
      // until the salon decides, and the fee says why. Stripe's fee is still
      // recorded, which marks it settled (a resent event does nothing) and
      // lets it be refunded like any other.
      await c.query(`UPDATE fee_charges SET ${markPaid}, stripe_fee_cents = $5::int, ${keepNeedsPerson(6)} WHERE id = $1::uuid`,
        [fee.id, PAYING, chargeId, chargedAt.toISOString(), stripeFee, NEEDS_PERSON, 'no_arrangement']);
      return { result: 'no_arrangement' };
    }
    const salon = await salonOf(c, fee.tenant_id);
    const stylist = await stylistOf(c, fee.stylist_id);
    let due = { rentCents: 0, platformCents: 0 };
    if (stylist) {
      // The rent owed and what is due as at the charge, the same instant
      // the holdback is tagged with below: with carry-forward off, asking
      // "now" after a period boundary would read the next period's rent as
      // due and withhold it into this one.
      await accrueRent(c, stylist, chargedAt, { timeZone: salon.timeZone });
      due = await ledgerDue(c, stylist.id, chargedAt, { carryForward: salon.pay.rentCarryForward, timeZone: salon.timeZone });
    }
    const split = splitCharge({
      grossCents: fee.amount_cents,
      stripeFeeCents: stripeFee,
      arrangement: fee.arrangement,
      rentDueCents: due.rentCents,
      platformDueCents: due.platformCents,
    });
    const shares = [
      ['stylist', split.stylistCents, stylist?.account || null],
      ['salon', split.salonCents, salon.account],
      ['booth_rent', split.rentCents, salon.account],
    ];
    for (const [kind, cents, destination] of shares) {
      // A zero share is no transfer at all; splitCharge never gives a negative one.
      if (cents <= 0) continue;
      await c.query(
        `INSERT INTO fee_transfers (fee_charge_id, kind, destination, amount_cents)
         VALUES ($1::uuid, $2::text, $3::text, $4::int)
         ON CONFLICT (fee_charge_id, kind) DO NOTHING`,
        [fee.id, kind, destination, cents],
      );
    }
    if (stylist && (split.rentCents > 0 || split.platformCents > 0)) {
      const period = await periodFor(c, stylist.id, salonToday(chargedAt, salon.timeZone));
      if (split.rentCents > 0) {
        await c.query(
          `INSERT INTO holdback_ledger (tenant_id, stylist_id, owed_to, kind, period_start, amount_cents, fee_charge_id)
           VALUES ($1::uuid, $2::uuid, 'salon', 'holdback', $3::date, $4::int, $5::uuid)
           ON CONFLICT (fee_charge_id) WHERE kind = 'holdback' DO NOTHING`,
          [fee.tenant_id, stylist.id, period, -split.rentCents, fee.id],
        );
      }
      if (split.platformCents > 0) {
        // The refund fee the stylist owed, paid off from this fee's share:
        // it stays on the platform, so it is a ledger row and no transfer.
        await c.query(
          `INSERT INTO holdback_ledger (tenant_id, stylist_id, owed_to, kind, period_start, amount_cents, fee_charge_id)
           VALUES ($1::uuid, $2::uuid, 'platform', 'refund_fee', $3::date, $4::int, $5::uuid)
           ON CONFLICT (fee_charge_id) WHERE kind = 'refund_fee' AND amount_cents < 0 DO NOTHING`,
          [fee.tenant_id, stylist.id, period, -split.platformCents, fee.id],
        );
      }
    }
    const pending = shares.some(([, cents, destination]) => cents > 0 && !destination);
    await c.query(
      `UPDATE fee_charges SET ${markPaid}, stripe_fee_cents = $5::int, ${keepNeedsPerson(6)} WHERE id = $1::uuid`,
      [fee.id, PAYING, chargeId, chargedAt.toISOString(), stripeFee, NEEDS_PERSON, pending ? 'payout_pending' : null],
    );
    return { result: 'settled', feeId: fee.id };
  });
  if (out.alert) await alertFeePaid(out.alert.feeId, out.alert.pi, out.alert.code);
  if (out.feeId) await sendTransfers(out.feeId);
  return out.result;
}

// ── Sending the shares, and finding out what became of one ─────────────
//
// A share's row says where it stands:
//   transfer_id     sent, and Stripe said so.
//   send_error      Stripe refused it for good: certainly never made. Only
//                   Resend sends it again, under a fresh key.
//   send_unknown    it may have been made: an answer that never came, or a
//                   send that was started (the marker is committed before
//                   Stripe hears of it) and never finished. Nothing sends it
//                   under a new key; reconcileShares finds out what became
//                   of it (below).
//   send_mismatch   Stripe has a transfer for it with other figures: a
//                   person must look (the salon was emailed). It stays
//                   unknown, and is not sent or reversed by the app.
//   none of these   not sent yet; destination null is nowhere to send it.
//
// What became of an unknown share is found out by its age, from
// send_started_at (when its key was first used):
//   - Under 23 hours, Stripe still holds the key's answer (it keeps one for
//     at least 24), so the same request is sent again under the same key.
//     Stripe answers with the transfer it already made, or makes it now,
//     exactly once; or answers 409 while the first request is still running,
//     and the share stays unknown. Its transfer group is never read then:
//     a transfer still being made, or not listed yet, is missing from it,
//     and "missing" would read as "never made" and be paid again.
//   - From 23 hours, the key may be gone, so sending again could pay twice:
//     the share is looked for in the visit's transfer group, where by then
//     anything made has long been listed. Not there means never made.
// The group is read only once no request for the share can still be running
// (send_tried_at, the last time the app asked, ten minutes back or more).
const FRESH_SQL = "(send_started_at IS NOT NULL AND send_started_at > now() - interval '23 hours')";
const RECENT_SQL = "(send_tried_at IS NOT NULL AND send_tried_at > now() - interval '10 minutes')";

// The test seams for a process killed part way through a send: afterMark is
// called once the attempt marker is committed and before the send begins;
// afterSend with the row right after createTransfer answers. Throwing from
// either stops there, as a kill would (afterSend's rolls back the record).
let afterMark = null;
let afterSend = null;
export function setAfterMarkForTests(fn) { afterMark = fn; }
export function setAfterSendForTests(fn) { afterSend = fn; }

/**
 * The transfer a share is sent as: the first time and on every retry under
 * its key, so Stripe sees the same request each time (a key reused with
 * other figures is refused). A share's amount, destination and key do not
 * change while its outcome is unknown: refunds and lost disputes wait, and
 * Resend leaves it alone.
 */
const transferRequest = (fee, t) => ({
  // Less anything a refund took off it before it went.
  amountCents: t.amount_cents - t.reversed_cents,
  destination: t.destination,
  idempotencyKey: t.send_key || `fee-${fee.id}-${t.kind}`,
  group: `booking_${fee.appointment_id}`,
  sourceTransaction: fee.charge_id,
  description: `${fee.kind === 'late_cancel' ? 'Late-cancel' : 'No-show'} fee, ${SHARE_WORDS[t.kind]}`,
  // {fee, share} is how reconcileShares finds it again; rent also says it
  // is rent, for the salon's own Stripe.
  metadata: {
    type: t.kind === 'booth_rent' ? 'booth_rent' : 'fee_share', share: t.kind, fee: fee.id, tenant: fee.tenant_id,
  },
});

/**
 * Why an answer that was not clear leaves a share unknown: Stripe still
 * running the first request under that key (409), the key held with other
 * figures (idempotency_error), or no answer at all.
 */
function unclearWhy(err) {
  if (err instanceof StripeError && err.status === 409) return 'in_progress';
  if (err instanceof StripeError && err.type === 'idempotency_error') return 'key_conflict';
  return 'unreachable';
}

/** The fee's payout label, from its shares as they stand, where the label is the payouts' to set. */
async function labelFee(c, fee) {
  const { rows: [left] } = await c.query(
    `SELECT coalesce(bool_or(destination IS NULL), false) AS pending,
            coalesce(bool_or(send_error IS NOT NULL), false) AS refused,
            coalesce(bool_or(send_unknown IS NOT NULL), false) AS unknown
       FROM fee_transfers
      WHERE fee_charge_id = $1::uuid AND transfer_id IS NULL AND amount_cents > reversed_cents`,
    [fee.id],
  );
  // A share that may have gone is what a person most needs to look at.
  const error = left.unknown ? 'payout_unknown'
    : left.refused ? 'payout_failed' : left.pending ? 'payout_pending' : null;
  if (PAYOUT_ERRORS.includes(fee.error) && fee.error !== error) {
    await c.query('UPDATE fee_charges SET error = $2::text WHERE id = $1::uuid', [fee.id, error]);
  }
}

/**
 * One share's send, in its own transaction under the fee's lock (a dispute
 * or refund arriving meanwhile waits, and the share is checked again under
 * it), its answer kept at once. Either a first send, whose marker the
 * caller committed (`startedAt` is that marker's), or a retry under the
 * share's own key of one whose outcome is unknown and under 23 hours old
 * (`retry`). Returns null when it went, was refused for good, or was no
 * longer this call's to send; else { why, miss } for a share left unknown
 * (why 'held': not asked again, the fee being disputed or not ready).
 */
async function sendRow(feeId, id, { retry = false, startedAt = null } = {}) {
  return transaction(async (c) => {
    const fee = await lockFeeRow(c, 'id = $1::uuid', [feeId]);
    const { rows: [t] } = await c.query(
      `SELECT *, ${FRESH_SQL} AS fresh FROM fee_transfers WHERE id = $1::uuid FOR UPDATE`, [id]);
    if (!t || t.transfer_id || t.send_error) return null;
    if (retry) {
      // Settled meanwhile (another reconcile), or no longer one to retry.
      if (!t.send_unknown || t.send_mismatch || !t.fresh || t.amount_cents <= t.reversed_cents) return null;
      // A disputed fee sends nothing: not even a retry, which would make
      // the transfer if the first request never reached Stripe.
      if (!fee || FROZEN.includes(fee.status) || fee.stripe_fee_cents == null || !fee.charge_id) return { why: 'held' };
    } else {
      // Still this attempt's, and nothing arrived meanwhile that stops it
      // (a reconcile that settled it, a dispute): else it is not sent.
      if (t.send_unknown !== 'sending' || String(t.send_started_at) !== String(startedAt)) return null;
      if (!fee || FROZEN.includes(fee.status)) {
        // This attempt never reached Stripe: the share is simply unsent.
        await c.query(
          'UPDATE fee_transfers SET send_unknown = NULL, send_started_at = NULL, send_tried_at = NULL WHERE id = $1::uuid', [id]);
        return null;
      }
    }
    let tr;
    try {
      tr = await createTransfer(transferRequest(fee, t));
    } catch (err) {
      const why = String(err.message || 'No answer from Stripe').slice(0, 500);
      if (definiteRefusal(err)) {
        // Refused, now or the first time (Stripe returns a key's refusal
        // again): certainly never made, so Resend may send it afresh.
        console.error('fee payout refused by Stripe', fee.id, t.kind, err.message);
        await c.query(
          `UPDATE fee_transfers SET send_error = $2::text, send_unknown = NULL, send_started_at = NULL, send_tried_at = NULL
            WHERE id = $1::uuid`, [id, why]);
        return null;
      }
      console.error('fee payout: no clear answer from Stripe', fee.id, t.kind, retry ? 'retry' : 'send', err.message);
      // send_started_at is kept: the share's age is from its key's first use.
      await c.query('UPDATE fee_transfers SET send_unknown = $2::text WHERE id = $1::uuid', [id, why]);
      return { why: unclearWhy(err), miss: `${t.kind}: ${err.message}` };
    }
    if (afterSend) await afterSend(t);
    if (!tr?.id) {
      await c.query("UPDATE fee_transfers SET send_unknown = 'Stripe returned no transfer' WHERE id = $1::uuid", [id]);
      return { why: 'unreachable', miss: `${t.kind}: Stripe returned no transfer` };
    }
    // Sent net of anything already taken off it, so nothing of that is
    // owed back at Stripe (reverse_settled_cents).
    await c.query(
      `UPDATE fee_transfers SET transfer_id = $2::text, send_error = NULL, send_unknown = NULL, send_started_at = NULL,
              send_tried_at = NULL, reverse_settled_cents = reversed_cents
        WHERE id = $1::uuid`, [id, tr.id]);
    return null;
  });
}

/**
 * Finds out what became of each share of the fee whose outcome is unknown
 * (`only` limits it to those rows), by its age (see above):
 *   - under 23 hours: sent again under its own key with the same request
 *     (never with `hold`, for a lost dispute, or while the fee is disputed:
 *     then it is left unknown, 'held');
 *   - from 23 hours, once nothing for it can still be running: looked for in
 *     the visit's transfer group, by the {fee, share} its metadata carries.
 *     Found with the same amount and destination, its id is kept; not there,
 *     it was never made and becomes refused ('not_created'), for Resend's
 *     fresh key; found with other figures or more than once, it is marked
 *     send_mismatch and the salon is told once.
 *
 * Returns { unresolved: [{ id, why }] }: the shares still unknown, why being
 * 'in_progress' (Stripe is still running the request), 'unreachable',
 * 'key_conflict' or 'held'. A share Stripe has with other figures is not in
 * it: it is a person's now, not something to wait for.
 */
async function reconcileShares(feeId, { only = null, tenantId = null, hold = false } = {}) {
  const unresolved = [];
  const mismatches = [];
  const pick = `fee_charge_id = $1::uuid AND transfer_id IS NULL AND send_unknown IS NOT NULL AND send_mismatch IS NULL
                AND amount_cents > reversed_cents AND ($2::uuid[] IS NULL OR id = ANY($2::uuid[]))`;
  // Which shares are unknown, and which are young enough to ask again. The
  // time of asking is committed before Stripe hears of it, so a process
  // killed during the retry still leaves the group unread for a while.
  const plan = await transaction(async (c) => {
    const fee = await lockFeeRow(c, 'id = $1::uuid AND ($2::uuid IS NULL OR tenant_id = $2::uuid)', [feeId, tenantId]);
    if (!fee) return null;
    const { rows } = await c.query(`SELECT id, ${FRESH_SQL} AS fresh FROM fee_transfers WHERE ${pick} ORDER BY kind FOR UPDATE`,
      [fee.id, only]);
    if (!rows.length) return null;
    const held = hold || FROZEN.includes(fee.status) || fee.stripe_fee_cents == null || !fee.charge_id;
    const fresh = rows.filter((r) => r.fresh).map((r) => r.id);
    const retry = held ? [] : fresh;
    if (retry.length) await c.query('UPDATE fee_transfers SET send_tried_at = now() WHERE id = ANY($1::uuid[])', [retry]);
    return { fee, retry, held: held ? fresh : [], old: rows.length > fresh.length };
  });
  if (!plan) return { unresolved };
  for (const id of plan.held) unresolved.push({ id, why: 'held' });
  for (const id of plan.retry) {
    const left = await sendRow(feeId, id, { retry: true });
    if (left) unresolved.push({ id, why: left.why });
  }
  await transaction(async (c) => {
    const fee = await lockFeeRow(c, 'id = $1::uuid', [feeId]);
    if (!fee) return;
    if (plan.old) {
      const { rows } = await c.query(
        `SELECT *, ${RECENT_SQL} AS recent FROM fee_transfers WHERE ${pick} AND NOT ${FRESH_SQL} ORDER BY kind FOR UPDATE`,
        [fee.id, only]);
      // Asked about moments ago: that request may still be running.
      for (const t of rows.filter((r) => r.recent)) unresolved.push({ id: t.id, why: 'in_progress' });
      const look = rows.filter((r) => !r.recent);
      let found = null;
      if (look.length) {
        try {
          found = await listTransfers({ transferGroup: `booking_${fee.appointment_id}` });
        } catch (err) {
          console.error('fee payout: could not ask Stripe what became of a share', fee.id, err.message);
          for (const t of look) unresolved.push({ id: t.id, why: 'unreachable' });
        }
      }
      for (const t of found ? look : []) {
        const mine = found.filter((tr) => tr?.metadata?.fee === fee.id && tr?.metadata?.share === t.kind);
        // What was sent: refunds wait while a share is unknown, so this is
        // still what the send asked for.
        const want = t.amount_cents - t.reversed_cents;
        const destination = (tr) => (typeof tr.destination === 'string' ? tr.destination : tr.destination?.id);
        if (!mine.length) {
          await c.query(
            `UPDATE fee_transfers SET send_error = 'not_created', send_unknown = NULL, send_started_at = NULL, send_tried_at = NULL
              WHERE id = $1::uuid`, [t.id]);
        } else if (mine.length === 1 && mine[0].amount === want && destination(mine[0]) === t.destination) {
          await c.query(
            `UPDATE fee_transfers SET transfer_id = $2::text, send_unknown = NULL, send_error = NULL, send_started_at = NULL,
                    send_tried_at = NULL, reverse_settled_cents = reversed_cents
              WHERE id = $1::uuid`, [t.id, mine[0].id]);
        } else {
          const seen = mine.map((tr) => `${tr.id} ${tr.amount} to ${destination(tr)}`).join('; ');
          console.error('fee payout: Stripe has this share with other figures', fee.id, t.kind, seen);
          await c.query('UPDATE fee_transfers SET send_mismatch = $2::text WHERE id = $1::uuid',
            [t.id, `Expected ${want} to ${t.destination}; Stripe has ${seen}`.slice(0, 500)]);
          mismatches.push(t.id);
        }
      }
    }
    await labelFee(c, fee);
  });
  for (const id of mismatches) await alertShareMismatch(id);
  return { unresolved };
}

/** The salon is told once about a share Stripe has with other figures (alertFeeFailed's claim pattern). Never throws. */
async function alertShareMismatch(rowId) {
  let claimed = false;
  try {
    const { rows: [t] } = await query(
      `UPDATE fee_transfers SET mismatch_alerted_at = now()
        WHERE id = $1::uuid AND mismatch_alerted_at IS NULL
        RETURNING fee_charge_id, kind`,
      [rowId],
    );
    if (!t) return false;
    claimed = true;
    const { rows: [d] } = await query(
      `SELECT f.tenant_id, f.kind AS fee_kind, f.amount_cents, a.ref,
              COALESCE(NULLIF(c.name, ''), a.guest_name) AS client, s.name AS stylist
         FROM fee_charges f
         JOIN appointments a ON a.id = f.appointment_id
         LEFT JOIN contacts c ON c.id = a.contact_id
         LEFT JOIN stylists s ON s.id = a.stylist_id
        WHERE f.id = $1::uuid`,
      [t.fee_charge_id],
    );
    await sendPayoutCheckAlert({
      ref: d?.ref || '', client: d?.client, stylist: d?.stylist, kind: d?.fee_kind, amountCents: d?.amount_cents,
      share: SHARE_WORDS[t.kind] || t.kind,
    }, (await tenantById(d?.tenant_id)) || {});
    return true;
  } catch (err) {
    console.error('fee payout check alert not sent', rowId, err.message);
    if (claimed) {
      await query('UPDATE fee_transfers SET mismatch_alerted_at = NULL WHERE id = $1::uuid', [rowId]).catch(() => {});
    }
    return false;
  }
}

/**
 * Sends the shares of the fee that are decided, have somewhere to go, have
 * not gone and were not refused (`only` limits it to those rows: Resend's).
 * Any whose outcome is unknown is settled first (reconcileShares), on every
 * path (the webhook, a won dispute, Resend), and never sent under a new key.
 *
 * Each share goes in two steps, each committed: the attempt marker
 * (send_unknown 'sending', send_started_at), so a process killed during the
 * send leaves the share unknown rather than looking never sent; then the
 * send itself (sendRow). A later share's trouble never undoes an earlier
 * one's record.
 *
 * Its key is fee-<id>-<kind> as the split wrote it, or the fresh one Resend
 * gave it (send_key). Stripe refusing for good (definiteRefusal) marks it
 * send_error, for Resend. Anything else (a timeout, a dropped connection, a
 * 5xx, a 409, a key Stripe will not match), and an unknown share that is
 * still unknown after asking, throws once the others are done, unless the
 * fee is disputed: the webhook answers 500 and Stripe's retry asks again.
 */
async function sendTransfers(feeId, { only = null } = {}) {
  const { unresolved } = await reconcileShares(feeId, { only });
  const misses = [];
  const { rows: todo } = await query(
    `SELECT id FROM fee_transfers
      WHERE fee_charge_id = $1::uuid AND transfer_id IS NULL AND destination IS NOT NULL
        AND send_error IS NULL AND send_unknown IS NULL AND amount_cents > reversed_cents
        AND ($2::uuid[] IS NULL OR id = ANY($2::uuid[]))
      ORDER BY kind`,
    [feeId, only],
  );
  for (const { id } of todo) {
    const marked = await transaction(async (c) => {
      const fee = await lockFeeRow(c, 'id = $1::uuid', [feeId]);
      if (!fee || fee.stripe_fee_cents == null || !fee.charge_id || FROZEN.includes(fee.status)) return null;
      const { rows: [t] } = await c.query(
        `UPDATE fee_transfers SET send_unknown = 'sending', send_started_at = now(), send_tried_at = now()
          WHERE id = $1::uuid AND transfer_id IS NULL AND destination IS NOT NULL
            AND send_error IS NULL AND send_unknown IS NULL AND amount_cents > reversed_cents
          RETURNING send_started_at`,
        [id]);
      return t || null;
    });
    if (!marked) continue;
    if (afterMark) await afterMark(id);
    const left = await sendRow(feeId, id, { startedAt: marked.send_started_at });
    if (left?.miss) misses.push(left.miss);
  }
  const frozen = await transaction(async (c) => {
    const fee = await lockFeeRow(c, 'id = $1::uuid', [feeId]);
    if (fee) await labelFee(c, fee);
    return !fee || FROZEN.includes(fee.status);
  });
  // A disputed fee sends nothing, so its unknown shares wait for the dispute.
  if (!frozen) {
    for (const u of unresolved) if (u.why !== 'held') misses.push(`a share still unknown (${u.why})`);
  }
  if (misses.length) throw new Error(`Fee payout not sent yet (${misses.join('; ')}).`);
}

const SHARE_UNREACHABLE = 'Stripe could not be reached to check whether this share went. Try again shortly.';
const SHARE_IN_PROGRESS = 'This share is still being sent. Try again shortly.';
const SHARE_KEY_CONFLICT = "Stripe holds this share's request with other figures. The app looks it up in Stripe a day after it was sent.";
const UNKNOWN_REASON = { unreachable: SHARE_UNREACHABLE, in_progress: SHARE_IN_PROGRESS, key_conflict: SHARE_KEY_CONFLICT };
const SHARE_MISMATCH = 'Stripe has a transfer for this share with other figures. The salon was emailed; check it in Stripe.';
const SHARE_NOWHERE = 'There is no Stripe account to send it to yet.';
const SHARE_RETRYING = "This share is still being sent by Stripe's own retries.";

/**
 * The owner's Resend (or an admin's). First every share whose outcome is
 * unknown is settled with Stripe (reconcileShares: under 23 hours it is
 * sent again under its own key, which Stripe answers with the transfer it
 * made, or makes once; older, one not in its transfer group becomes
 * refused and can go here). Then only shares certainly never
 * made are sent: refused ones, and ones that had nowhere to go. Each takes
 * the stylist's or the salon's account as it is now and a fresh key,
 * fee-<id>-<kind>-r<n>, kept on the row: Stripe answers a key reused with
 * other figures with an error, and keeps a refusal under its key for a day.
 * A row Resend keyed whose send never started goes under that same key.
 * A share still unknown (its request still running at Stripe, Stripe out
 * of reach, or other figures there) is never sent from here under a new
 * key, and the reply says why. Nothing goes while the fee
 * is disputed.
 *
 * Returns { fee, notSent: [{ share, reason }] }.
 */
export async function resendFee(tenant, user, feeId) {
  if (!seesAll(user)) throw new HttpError(403, 'Only the salon owner or an admin can send a payout again.');
  if (!UUID.test(String(feeId || ''))) throw new HttpError(404, 'No such fee.');
  const { unresolved } = await reconcileShares(feeId, { tenantId: tenant.id });
  const unknownWhy = new Map(unresolved.map((u) => [u.id, u.why]));
  const { send, notSent } = await transaction(async (c) => {
    const fee = await lockFeeRow(c, 'id = $1::uuid AND tenant_id = $2::uuid', [feeId, tenant.id]);
    if (!fee) throw new HttpError(404, 'No such fee.');
    if (fee.stripe_fee_cents == null || FROZEN.includes(fee.status)) {
      throw new HttpError(409, 'Nothing from this fee can be paid out now.', 'FEE_STATE');
    }
    // Every share is owed back by then (applyRefund), so nothing would be
    // sent below either; said outright, whatever the label still reads.
    if (fee.refunded_cents >= fee.amount_cents) {
      throw new HttpError(409, 'This fee was refunded in full, so there is nothing to pay out.', 'FEE_STATE');
    }
    const salon = await salonOf(c, fee.tenant_id);
    const stylist = fee.stylist_id ? await stylistOf(c, fee.stylist_id) : null;
    const { rows } = await c.query(
      `SELECT * FROM fee_transfers
        WHERE fee_charge_id = $1::uuid AND transfer_id IS NULL AND amount_cents > reversed_cents
        ORDER BY kind FOR UPDATE`,
      [fee.id]);
    const ids = [];
    const skipped = [];
    for (const t of rows) {
      if (t.send_unknown) {
        // Still unknown after asking: its request still running at Stripe,
        // Stripe out of reach, or other figures there.
        const reason = t.send_mismatch ? SHARE_MISMATCH : UNKNOWN_REASON[unknownWhy.get(t.id)] || SHARE_IN_PROGRESS;
        skipped.push({ share: t.kind, reason });
      } else if (t.send_error || !t.destination) {
        const destination = (t.kind === 'stylist' ? stylist?.account : salon.account) || t.destination;
        if (!destination) { skipped.push({ share: t.kind, reason: SHARE_NOWHERE }); continue; }
        const n = t.resend_n + 1;
        await c.query(
          `UPDATE fee_transfers SET destination = $2::text, send_error = NULL, resend_n = $3::int, send_key = $4::text
            WHERE id = $1::uuid`,
          [t.id, destination, n, `fee-${fee.id}-${t.kind}-r${n}`]);
        ids.push(t.id);
      } else if (t.send_key) {
        // Keyed by an earlier Resend that stopped before sending (its
        // marker would say so if it had begun): under that same key.
        ids.push(t.id);
      } else {
        skipped.push({ share: t.kind, reason: SHARE_RETRYING });
      }
    }
    return { send: ids, notSent: skipped };
  });
  if (send.length) {
    try {
      await sendTransfers(feeId, { only: send });
    } catch (err) {
      console.error('fee resend: no clear answer from Stripe', feeId, err.message);
      throw new HttpError(502, 'Stripe did not answer, so a share may or may not have gone. Resend again shortly: the app checks with Stripe first.');
    }
  }
  return { fee: await getFee(tenant, user, feeId), notSent };
}

// ── Taking shares back ───────────────────────────────────────────────────

// Who keeps what Stripe would not take back from a share, and so owes it.
const OWED_BY = { stylist: 'stylist', salon: 'salon', booth_rent: 'salon' };

/**
 * Takes back at Stripe what the fee's refunds and lost dispute have booked
 * against its sent shares (reversed_cents), and has not been settled yet
 * (reverse_settled_cents). One share at a time, each in its own transaction
 * under the fee's lock, its result committed as soon as it is known, so a
 * process killed part way loses nothing already done.
 *
 * Exactly once, however often it runs and whatever Stripe's keys remember:
 * the transfer is read from Stripe first (amount, amount_reversed), and
 * only the difference between what is still there and what should be is
 * reversed. A reversal made before a crash, or under a key Stripe has since
 * forgotten, is found already done and only the rest is asked for.
 *
 * Stripe refusing for good (definiteRefusal: the account cannot be
 * debited) never undoes the refund: what is still owed is kept on the share
 * (reverse_refused_cents) and written down against whoever holds it (a
 * stylist owes the platform, an adjustment withheld from their next fee
 * payout; booth rent the salon kept means the rent stands as paid, so the
 * restore is offset; the salon's own share has no stylist to owe it, and is
 * the alert's alone), and the salon is told once. Anything unclear (no
 * answer, a 5xx, a 409) is left for the next run: returned in `pending`.
 */
async function settleReversals(feeId) {
  const { rows } = await query(
    `SELECT id FROM fee_transfers
      WHERE fee_charge_id = $1::uuid AND transfer_id IS NOT NULL AND reversed_cents > reverse_settled_cents
      ORDER BY kind`,
    [feeId]);
  const pending = [];
  const refused = [];
  for (const { id } of rows) {
    const out = await transaction(async (c) => {
      const fee = await lockFeeRow(c, 'id = $1::uuid', [feeId]);
      const { rows: [t] } = await c.query('SELECT * FROM fee_transfers WHERE id = $1::uuid FOR UPDATE', [id]);
      if (!fee || !t || !t.transfer_id || t.reversed_cents <= t.reverse_settled_cents) return null;
      const settle = (extra = '', params = []) => c.query(
        `UPDATE fee_transfers SET reverse_settled_cents = reversed_cents${extra} WHERE id = $1::uuid`, [t.id, ...params]);
      let tr;
      try {
        tr = await getTransfer(t.transfer_id);
      } catch (err) {
        console.error('fee reversal: could not read the transfer', fee.id, t.kind, err.message);
        return { pending: { share: t.kind, why: unclearWhy(err) } };
      }
      if (!Number.isInteger(tr?.amount) || !Number.isInteger(tr?.amount_reversed ?? 0)) {
        return { pending: { share: t.kind, why: 'unreachable' } };
      }
      // What should still be at the account: the share less what was taken
      // off it, plus what Stripe already refused to give back.
      const target = t.amount_cents - t.reversed_cents + t.reverse_refused_cents;
      const owed = tr.amount - (tr.amount_reversed || 0) - Math.max(target, 0);
      if (owed <= 0) {
        await settle();
        return null;
      }
      const key = fee.status === 'dispute_lost'
        ? `fee-${fee.id}-dispute-${t.kind}`
        : `fee-${fee.id}-reverse-${t.kind}-${fee.refunded_cents}`;
      try {
        await reverseTransfer({ transfer: t.transfer_id, amountCents: owed, idempotencyKey: key });
      } catch (err) {
        if (!definiteRefusal(err)) {
          console.error('fee reversal: no clear answer from Stripe', fee.id, t.kind, err.message);
          return { pending: { share: t.kind, why: unclearWhy(err) } };
        }
        console.error('fee reversal refused by Stripe', fee.id, t.kind, err.message);
        await settle(', reverse_refused_cents = reverse_refused_cents + $2::int, reverse_error = $3::text',
          [owed, String(err.message || 'Refused').slice(0, 500)]);
        if (fee.stylist_id && t.kind !== 'salon') {
          const { timeZone } = await salonOf(c, fee.tenant_id);
          const period = await periodFor(c, fee.stylist_id, chargeDay(fee, timeZone));
          if (t.kind === 'stylist') await addLedger(c, fee, 'platform', 'adjustment', owed, period);
          else await addLedger(c, fee, 'salon', 'adjustment', -owed, period);
        }
        return { refused: t.id };
      }
      await settle(', reverse_error = NULL');
      return null;
    });
    if (out?.pending) pending.push(out.pending);
    if (out?.refused) refused.push(out.refused);
  }
  for (const id of refused) await alertReversalRefused(id);
  return { pending };
}

/** The salon told once about a share Stripe would not give back (alertFeeFailed's claim pattern). Never throws. */
async function alertReversalRefused(rowId) {
  let claimed = false;
  try {
    const { rows: [t] } = await query(
      `UPDATE fee_transfers SET reverse_alerted_at = now()
        WHERE id = $1::uuid AND reverse_alerted_at IS NULL
        RETURNING fee_charge_id, kind, reverse_refused_cents, reverse_error`,
      [rowId],
    );
    if (!t) return false;
    claimed = true;
    const { rows: [d] } = await query(
      `SELECT f.tenant_id, f.kind AS fee_kind, a.ref,
              COALESCE(NULLIF(c.name, ''), a.guest_name) AS client, s.name AS stylist
         FROM fee_charges f
         JOIN appointments a ON a.id = f.appointment_id
         LEFT JOIN contacts c ON c.id = a.contact_id
         LEFT JOIN stylists s ON s.id = a.stylist_id
        WHERE f.id = $1::uuid`,
      [t.fee_charge_id],
    );
    await sendReversalRefusedAlert({
      ref: d?.ref || '', client: d?.client, stylist: d?.stylist, kind: d?.fee_kind,
      share: SHARE_WORDS[t.kind] || t.kind, owedCents: t.reverse_refused_cents, owedBy: OWED_BY[t.kind], reason: t.reverse_error,
    }, (await tenantById(d?.tenant_id)) || {});
    return true;
  } catch (err) {
    console.error('fee reversal alert not sent', rowId, err.message);
    if (claimed) await query('UPDATE fee_transfers SET reverse_alerted_at = NULL WHERE id = $1::uuid', [rowId]).catch(() => {});
    return false;
  }
}

const reversalsPending = (pending) => new Error(
  `Taking a payout back is not finished yet (${pending.map((p) => `${p.share}: ${p.why}`).join('; ')}).`);

// ── Refunds ──────────────────────────────────────────────────────────────

/**
 * Books a refund of `refundCents` on a fee whose row the caller holds
 * locked: each share taken back in proportion (reversalsFor), the rent and
 * any platform payoff owed again in proportion, the Stripe fee kept on the
 * refunded part charged to the stylist (always theirs, taken from their next
 * payout), and the fee's refunded total. It calls no Stripe: a share that
 * was sent is taken back at Stripe by settleReversals once this commits.
 */
async function applyRefund(c, fee, refundCents, timeZone) {
  const before = fee.refunded_cents;
  const after = before + refundCents;
  const { rows: transfers } = await c.query(
    'SELECT * FROM fee_transfers WHERE fee_charge_id = $1::uuid ORDER BY kind FOR UPDATE', [fee.id]);
  if (transfers.some(inFlight)) throw stillSending();
  const lines = reversalsFor(transfers, refundCents, fee.amount_cents);
  let rent = 0;
  for (let i = 0; i < transfers.length; i += 1) {
    const t = transfers[i];
    const { cents } = lines[i];
    if (cents <= 0) continue;
    // A share never sent (no destination, or refused) is simply owed for
    // less; one that was sent is reversed at Stripe by settleReversals.
    await c.query('UPDATE fee_transfers SET reversed_cents = reversed_cents + $2::int WHERE id = $1::uuid', [t.id, cents]);
    if (t.kind === 'booth_rent') rent += cents;
  }
  if (fee.stylist_id) {
    const period = await periodFor(c, fee.stylist_id, chargeDay(fee, timeZone));
    if (rent > 0) await addLedger(c, fee, 'salon', 'restore', rent, period);
    // What this fee kept on the platform towards an earlier refund fee is
    // refunded in the same proportion, so that much is owed again. Rounded
    // on the running totals, so a fee refunded in parts gives back exactly
    // what it kept.
    const { kept } = await platformKept(c, fee.id);
    const share = Math.round(kept * after / fee.amount_cents) - Math.round(kept * before / fee.amount_cents);
    if (share > 0) await addLedger(c, fee, 'platform', 'restore', share, period);
    const refundFeeCents = Math.round(fee.stripe_fee_cents * refundCents / fee.amount_cents);
    if (refundFeeCents > 0) await addLedger(c, fee, 'platform', 'refund_fee', refundFeeCents, period);
  }
  await c.query(
    `UPDATE fee_charges SET refunded_cents = $2::int,
            status = CASE WHEN $2::int >= amount_cents AND status = 'succeeded' THEN 'refunded' ELSE status END
      WHERE id = $1::uuid`,
    [fee.id, after],
  );
  // A share refunded whole waits for nobody: its label goes with it, or the
  // console went on offering Resend payout (the live $1 test, 2026-12-15).
  await labelFee(c, fee);
}

/**
 * The console's Refund: the owner or an admin gives back part or all of a
 * paid fee. Managers decide fees but do not refund them.
 *
 * Under the fee's lock, Stripe is asked first how much it has refunded on
 * the charge. More than the fee has booked means a refund already went
 * (one whose answer was lost, or one made in Stripe's dashboard whose
 * webhook is still to come): that is booked and this request is refused,
 * since it may be the same refund pressed again. So is a request after a
 * console refund whose answer was lost (refund_target_cents) and which
 * Stripe shows did go, even when its webhook has booked it meanwhile: only
 * the marker can tell that retry from a genuine second refund.
 *
 * Otherwise the refund is made, with a key of the refunded total it makes,
 * and booked by applyRefund. An answer lost on the refund, or a booking that
 * fails after Stripe refunded, keeps the marker and answers 502; the
 * charge.refunded webhook books it. Once booked, the shares are taken back
 * at Stripe (settleReversals); one not finished answers 502 saying the
 * refund itself went, and the webhook finishes it.
 *
 * `expectedRefundedCents` is the refunded total the console showed when the
 * amount was chosen. Under the lock it must still be the fee's: a second
 * press of the same refund (or a refund somebody else made meanwhile) finds
 * a larger total and is refused, never made twice under a new key.
 */
export async function refundFee(tenant, user, feeId, amountCents, expectedRefundedCents) {
  if (!seesAll(user)) throw new HttpError(403, 'Only the salon owner or an admin can refund a fee.');
  if (!UUID.test(String(feeId || ''))) throw new HttpError(404, 'No such fee.');
  if (!Number.isInteger(amountCents) || amountCents <= 0) {
    throw new HttpError(400, 'Enter how much to refund, in cents, more than zero.');
  }
  if (!Number.isInteger(expectedRefundedCents) || expectedRefundedCents < 0) {
    throw new HttpError(400, 'Say how much of this fee was already refunded when the amount was chosen.');
  }
  const timeZone = tenant.timezone || 'UTC';
  // A share whose outcome is unknown is settled first (sent again under its
  // own key while young); only one still unknown after that (its request
  // still running at Stripe, or Stripe out of reach) holds the refund up.
  await reconcileShares(feeId, { tenantId: tenant.id });
  const out = await transaction(async (c) => {
    const fee = await lockFeeRow(c, 'id = $1::uuid AND tenant_id = $2::uuid', [feeId, tenant.id]);
    if (!fee) throw new HttpError(404, 'No such fee.');
    if (!['succeeded', 'refunded'].includes(fee.status) || fee.stripe_fee_cents == null || !fee.charge_id) {
      throw new HttpError(409, 'Only a paid fee can be refunded.', 'FEE_STATE');
    }
    if (fee.refunded_cents !== expectedRefundedCents) {
      throw new HttpError(409,
        `This fee now has ${dollars(fee.refunded_cents)} refunded, not ${dollars(expectedRefundedCents)}. Nothing more was refunded. Check the amount and try again.`,
        'REFUND_CHANGED');
    }
    let charge;
    try {
      charge = await getCharge(fee.charge_id);
    } catch (err) {
      console.error('fee refund: could not read the charge', fee.id, err.message);
      throw new HttpError(502, 'Could not check this payment with Stripe. Nothing was refunded; try again.');
    }
    const atStripe = Math.min(Number.isInteger(charge?.amount_refunded) ? charge.amount_refunded : 0, fee.amount_cents);
    const target = fee.refund_target_cents;
    if (atStripe > fee.refunded_cents || (target != null && atStripe >= target)) {
      if (atStripe > fee.refunded_cents) await applyRefund(c, fee, atStripe - fee.refunded_cents, timeZone);
      await c.query('UPDATE fee_charges SET refund_target_cents = NULL WHERE id = $1::uuid', [fee.id]);
      return { already: true };
    }
    if (fee.status !== 'succeeded') throw new HttpError(409, 'Only a paid fee can be refunded.', 'FEE_STATE');
    const left = fee.amount_cents - fee.refunded_cents;
    if (amountCents > left) throw new HttpError(400, `At most ${dollars(left)} of this fee can still be refunded.`);
    // Checked before any money moves, not only once it has.
    const { rows: transfers } = await c.query('SELECT * FROM fee_transfers WHERE fee_charge_id = $1::uuid', [fee.id]);
    if (transfers.some(inFlight)) throw stillSending();
    const after = fee.refunded_cents + amountCents;
    const remember = () => c.query('UPDATE fee_charges SET refund_target_cents = $2::int WHERE id = $1::uuid', [fee.id, after]);
    try {
      await refundCharge({ charge: fee.charge_id, amountCents, idempotencyKey: `fee-${fee.id}-refund-${after}` });
    } catch (err) {
      if (err instanceof StripeError && ([400, 402, 404].includes(err.status) || err.code === 'not_configured')) {
        throw new HttpError(409, `Stripe did not make the refund: ${err.message}`, 'REFUND_REFUSED');
      }
      console.error('fee refund: no clear answer from Stripe', fee.id, err.message);
      await remember();
      return { lost: true };
    }
    // Booked or not at all: a failure part way leaves no half-booked refund,
    // only the marker, committed, so the next try asks Stripe first.
    await c.query('SAVEPOINT booking');
    try {
      await applyRefund(c, fee, amountCents, timeZone);
      await c.query('UPDATE fee_charges SET refund_target_cents = NULL WHERE id = $1::uuid', [fee.id]);
    } catch (err) {
      await c.query('ROLLBACK TO SAVEPOINT booking');
      console.error('fee refund made but not booked', fee.id, err.message);
      await remember();
      return { unbooked: true };
    }
    return { ok: true };
  });
  // Booked (now, or by the "already" path): what it took off the shares goes
  // back at Stripe. Never undoes the refund; what is not finished is said.
  const { pending } = out.lost || out.unbooked ? { pending: [] } : await settleReversals(feeId);
  if (out.already) throw new HttpError(409, 'That refund already went through.', 'REFUND_DONE');
  if (out.lost) {
    throw new HttpError(502, 'Stripe did not answer. Try again in a moment: the app checks with Stripe first, so the client is never refunded twice.');
  }
  if (out.unbooked || pending.length) {
    throw new HttpError(502,
      'The refund went through. Taking it back from the payouts did not finish; it finishes when Stripe confirms the refund.');
  }
  return getFee(tenant, user, feeId);
}

/**
 * charge.refunded: a refund made anywhere (the console, or Stripe's own
 * dashboard) booked once. The charge says how much has been refunded in
 * all; only what this fee has not booked yet is booked. A refund the
 * console made was booked under the lock this waits for, so it finds
 * nothing left.
 *
 * A fee not split yet: if its success is still to be heard (it is being
 * paid, or disputed), the throw makes the webhook answer 500 and Stripe
 * send it again later. A fee that will never be split (waived, an earlier
 * attempt's money, a mismatch: the salon was alerted) is left alone and
 * logged, never thrown for, or Stripe would retry it for days.
 */
export async function onRefund(_db, charge) {
  if (!charge?.id || typeof charge.id !== 'string') return 'ignored';
  const pi = typeof charge.payment_intent === 'string' ? charge.payment_intent : charge.payment_intent?.id || null;
  const where = 'charge_id = $1::text OR ($2::text IS NOT NULL AND payment_intent_id = $2::text)';
  const { rows: [known] } = await query(`SELECT id FROM fee_charges WHERE ${where} ORDER BY id LIMIT 1`, [charge.id, pi]);
  if (!known) return 'ignored';
  // Shares whose outcome is unknown are settled first; one still unknown
  // (its request still running at Stripe, or Stripe out of reach) makes
  // applyRefund throw, and Stripe's retry of this webhook tries again.
  await reconcileShares(known.id);
  const result = await transaction(async (c) => {
    const fee = await lockFeeRow(c, where, [charge.id, pi]);
    if (!fee) return 'ignored';
    const refunded = charge.amount_refunded;
    if (!Number.isInteger(refunded) || refunded < 0) return 'ignored';
    const delta = Math.min(refunded, fee.amount_cents) - fee.refunded_cents;
    if (delta <= 0) return 'already';
    if (fee.stripe_fee_cents == null) {
      const coming = (PAYING.includes(fee.status) || fee.status === 'disputed') && !NEEDS_PERSON.includes(fee.error);
      if (coming) throw new Error('A refund arrived before its fee was settled.');
      console.error('refund on a fee that was never split', fee.id, fee.status, fee.error);
      return 'ignored';
    }
    const { timeZone } = await salonOf(c, fee.tenant_id);
    await applyRefund(c, fee, delta, timeZone);
    return 'refund';
  });
  // Booked now or before ('already', when the console booked it but its
  // reversals did not finish): the shares go back at Stripe. Anything not
  // finished throws, and Stripe's retry of this event finishes it.
  if (result === 'refund' || result === 'already') {
    const { pending } = await settleReversals(known.id);
    if (pending.length) throw reversalsPending(pending);
  }
  return result;
}

// ── Disputes ─────────────────────────────────────────────────────────────

/** What a lost dispute cost: the fees on its balance transactions, as Stripe reports them. */
export async function disputeCost(dispute) {
  let bts = dispute.balance_transactions;
  if (!Array.isArray(bts)) bts = (await getDispute(dispute.id))?.balance_transactions;
  if (!Array.isArray(bts)) throw new Error('Stripe did not say what the dispute cost.');
  const total = bts.reduce((n, bt) => n + (Number.isInteger(bt?.fee) ? bt.fee : 0), 0);
  return Math.max(0, total);
}

/**
 * charge.dispute.created and charge.dispute.closed.
 *   - Opened: the fee is disputed, and nothing more is paid out of it (a
 *     settle that arrives later writes its split but sends nothing).
 *   - Lost: every share taken back in full (one never sent is cancelled),
 *     the rent and any platform payoff owed again, the dispute's cost kept
 *     on the fee with who carries it under the salon's setting, and a
 *     dispute_fee row on the stylist's ledger when it is them.
 *   - Won: back to paid (or refunded, if it had been), and what was held goes.
 * Each happens once: the fee's state, under its lock, says whether it has.
 */
export async function onDispute(_db, dispute, type = null) {
  if (!dispute?.id) return 'ignored';
  const lost = dispute.status === 'lost';
  const won = dispute.status === 'won' || dispute.status === 'warning_closed';
  // A closed dispute in a state not known here is left alone, not guessed at.
  if (type === 'charge.dispute.closed' && !lost && !won) return 'ignored';
  const chargeId = typeof dispute.charge === 'string' ? dispute.charge : dispute.charge?.id || null;
  const pi = typeof dispute.payment_intent === 'string' ? dispute.payment_intent : dispute.payment_intent?.id || null;
  if (!chargeId && !pi) return 'ignored';
  const cost = lost ? await disputeCost(dispute) : 0;
  if (lost) {
    // What became of a share whose outcome is unknown, before shares are
    // reversed or cancelled: one that went must be taken back. `hold`: a
    // lost dispute sends nothing, not even a retry under the share's key, so
    // a share under 23 hours old stays unknown and this event is answered
    // 500 until it can be looked up in its transfer group.
    const { rows: [known] } = await query(
      `SELECT id FROM fee_charges
        WHERE ($1::text IS NOT NULL AND charge_id = $1::text) OR ($2::text IS NOT NULL AND payment_intent_id = $2::text)
        ORDER BY id LIMIT 1`, [chargeId, pi]);
    if (known) await reconcileShares(known.id, { hold: true });
  }
  const out = await transaction(async (c) => {
    const fee = await lockFeeRow(c,
      '($1::text IS NOT NULL AND charge_id = $1::text) OR ($2::text IS NOT NULL AND payment_intent_id = $2::text)',
      [chargeId, pi]);
    if (!fee) return { result: 'ignored' };
    if (!lost && !won) {
      if (FROZEN.includes(fee.status)) return { result: 'already' };
      // A created event can arrive after the dispute has closed (Stripe does
      // not keep order), and its own copy still says it is open. Stripe's
      // current copy decides: closed already (won, and the fee back to paid),
      // it must not freeze the fee again.
      const current = await getDispute(dispute.id);
      if (['won', 'lost', 'warning_closed'].includes(current?.status)) return { result: 'closed_already' };
      await c.query(
        "UPDATE fee_charges SET status = 'disputed', charge_id = COALESCE(charge_id, $2::text) WHERE id = $1::uuid",
        [fee.id, chargeId]);
      return { result: 'disputed' };
    }
    if (won) {
      // Won already. Its sends are finished (a share left unknown by the
      // first try made it answer 500, and this is Stripe's retry).
      if (fee.status !== 'disputed') {
        return { result: 'already', feeId: FROZEN.includes(fee.status) || fee.stripe_fee_cents == null ? null : fee.id };
      }
      // Never settled (its success not heard yet): back to waiting for it.
      await c.query(
        `UPDATE fee_charges SET status = CASE WHEN stripe_fee_cents IS NULL THEN 'charging'
                                              WHEN refunded_cents >= amount_cents THEN 'refunded'
                                              ELSE 'succeeded' END
          WHERE id = $1::uuid`,
        [fee.id]);
      return { result: 'won', feeId: fee.id };
    }
    if (fee.status === 'dispute_lost') return { result: 'already', reverse: fee.id };
    const { rows: transfers } = await c.query(
      'SELECT * FROM fee_transfers WHERE fee_charge_id = $1::uuid ORDER BY kind FOR UPDATE', [fee.id]);
    // Whether a share went is not known yet (too young to look up, or
    // Stripe out of reach), so nothing is reversed or cancelled; the throw
    // makes Stripe send this again.
    if (transfers.some(inFlight)) throw new Error('A payout from this fee is not confirmed yet, so it cannot be reversed.');
    let rent = 0;
    for (const t of transfers) {
      const left = t.amount_cents - t.reversed_cents;
      if (left <= 0) continue;
      // Stripe has it with other figures: the salon was told, and a person
      // takes it back; here it is only closed.
      if (t.send_mismatch) console.error('lost dispute: a share Stripe has with other figures is left to a person', fee.id, t.kind);
      // Taken back at Stripe by settleReversals, once this commits.
      await c.query('UPDATE fee_transfers SET reversed_cents = amount_cents WHERE id = $1::uuid', [t.id]);
      if (t.kind === 'booth_rent') rent += left;
    }
    const { pay, timeZone } = await salonOf(c, fee.tenant_id);
    const payer = pay.disputeFeePayer;
    if (fee.stylist_id) {
      const period = await periodFor(c, fee.stylist_id, chargeDay(fee, timeZone));
      if (rent > 0) await addLedger(c, fee, 'salon', 'restore', rent, period);
      const { kept, restored } = await platformKept(c, fee.id);
      if (kept - restored > 0) await addLedger(c, fee, 'platform', 'restore', kept - restored, period);
      if (payer === 'stylist' && cost > 0) await addLedger(c, fee, 'platform', 'dispute_fee', cost, period);
    }
    await c.query(
      `UPDATE fee_charges SET status = 'dispute_lost', charge_id = COALESCE(charge_id, $2::text),
              dispute_fee_cents = $3::int, dispute_fee_payer = $4::text
        WHERE id = $1::uuid`,
      [fee.id, chargeId, cost, payer]);
    return { result: 'lost', reverse: fee.id };
  });
  if (out.feeId) await sendTransfers(out.feeId);
  // Lost now or before (Stripe's retry of an event whose reversals did not
  // finish): the shares go back at Stripe; anything not finished throws.
  if (out.reverse) {
    const { pending } = await settleReversals(out.reverse);
    if (pending.length) throw reversalsPending(pending);
  }
  return out.result;
}
