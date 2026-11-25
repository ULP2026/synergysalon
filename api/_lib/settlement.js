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
 *   - Refunds and reversals carry keys made from the fee's own figures, and
 *     the fee's lock is held while they go, so the webhook for a refund the
 *     console made waits for it and then finds nothing left to book.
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
import { sendFeePaidAlert } from './email.js';
import {
  UUID, definiteRefusal, feeForIntent, getFee, intentMetadata,
} from './fees.js';
import { HttpError } from './http.js';
import { paySettingsFrom } from './noshow-policy.js';
import { accrueRent, ledgerDue, salonToday } from './rent.js';
import { seesAll } from './scope.js';
import { reversalsFor, splitCharge } from './split.js';
import {
  StripeError, createTransfer, getCharge, getDispute, refundCharge, reverseTransfer,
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
async function salonOf(c, tenantId) {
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
async function stylistOf(c, stylistId) {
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
async function periodFor(c, stylistId, day) {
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

// A share decided and meant to go, not confirmed by Stripe and not refused
// by it: it may be on its way, so its amount cannot be changed under it. A
// share Stripe refused for good (send_error) is not on its way, and a refund
// simply lowers what is owed on it.
const inFlight = (t) => Boolean(t.destination) && !t.transfer_id && !t.send_error && t.amount_cents > t.reversed_cents;
const stillSending = () => new HttpError(409,
  'A payout from this fee is still on its way. Try the refund again in a few minutes.', 'PAYOUT_IN_FLIGHT');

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

/**
 * payment_intent.succeeded for a no-show or late-cancel fee: split it and
 * pay it out. Returns what happened, for the webhook's reply.
 */
export async function settleFee(_db, pi) {
  if (!pi?.id) return 'ignored';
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
    const chargeId = typeof pi.latest_charge === 'string' ? pi.latest_charge : pi.latest_charge?.id;
    if (!chargeId) throw new Error('The payment has no charge yet.');
    // Stripe's own figure for what it took, never an estimate.
    const charge = await getCharge(chargeId);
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

/**
 * Sends the shares of the fee that are decided, have somewhere to go, have
 * not gone and were not refused, under the fee's lock (a dispute or a refund
 * arriving meanwhile waits, then sees what went). `only` limits it to those
 * rows (Resend's); without it, it is Stripe's webhook sending, or sending
 * again, what the split decided.
 *
 * Each row goes under its own key: fee-<id>-<kind> as the split wrote it,
 * or the fresh one Resend gave it (send_key). The same key with the same
 * request is how Stripe's retry of the webhook gets back a transfer it
 * already made rather than a second one.
 *
 * Stripe saying no for good (definiteRefusal: a destination that cannot
 * receive, a restricted account, a key reused with other figures) is kept
 * on the row as send_error, and the fee says payout_failed: it waits for
 * Resend, under a fresh key. Anything else (a timeout, a dropped
 * connection, a 5xx) may have made the transfer: the row keeps its key and
 * says so (send_unknown), the fee says payout_unknown, and this throws
 * after keeping the ones that went, so the webhook answers 500 and Stripe's
 * retry sends it again under that same key. Resend never sends such a row.
 *
 * A share with no destination (no Stripe account yet) stays unsent and the
 * fee says payout_pending, until Resend finds one.
 */
async function sendTransfers(feeId, { only = null } = {}) {
  const failed = await transaction(async (c) => {
    const { rows: [fee] } = await c.query('SELECT * FROM fee_charges WHERE id = $1::uuid FOR UPDATE', [feeId]);
    if (!fee || fee.stripe_fee_cents == null || !fee.charge_id || FROZEN.includes(fee.status)) return [];
    const { rows } = await c.query(
      `SELECT * FROM fee_transfers
        WHERE fee_charge_id = $1::uuid AND transfer_id IS NULL AND destination IS NOT NULL AND send_error IS NULL
          AND amount_cents > reversed_cents AND ($2::uuid[] IS NULL OR id = ANY($2::uuid[]))
        ORDER BY kind`,
      [fee.id, only],
    );
    const misses = [];
    for (const t of rows) {
      let tr;
      try {
        tr = await createTransfer({
          // Less anything a refund took off it before it went.
          amountCents: t.amount_cents - t.reversed_cents,
          destination: t.destination,
          idempotencyKey: t.send_key || `fee-${fee.id}-${t.kind}`,
          group: `booking_${fee.appointment_id}`,
          sourceTransaction: fee.charge_id,
          description: `${fee.kind === 'late_cancel' ? 'Late-cancel' : 'No-show'} fee, ${SHARE_WORDS[t.kind]}`,
          metadata: t.kind === 'booth_rent'
            ? { type: 'booth_rent', fee: fee.id, tenant: fee.tenant_id }
            : { type: 'fee_share', share: t.kind, fee: fee.id, tenant: fee.tenant_id },
        });
      } catch (err) {
        const why = String(err.message || 'No answer from Stripe').slice(0, 500);
        if (definiteRefusal(err)) {
          console.error('fee payout refused by Stripe', fee.id, t.kind, err.message);
          await c.query('UPDATE fee_transfers SET send_error = $2::text, send_unknown = NULL WHERE id = $1::uuid', [t.id, why]);
        } else {
          await c.query('UPDATE fee_transfers SET send_unknown = $2::text WHERE id = $1::uuid', [t.id, why]);
          misses.push(`${t.kind}: ${err.message}`);
        }
        continue;
      }
      if (!tr?.id) {
        await c.query("UPDATE fee_transfers SET send_unknown = 'Stripe returned no transfer' WHERE id = $1::uuid", [t.id]);
        misses.push(`${t.kind}: Stripe returned no transfer`);
        continue;
      }
      await c.query(
        'UPDATE fee_transfers SET transfer_id = $2::text, send_error = NULL, send_unknown = NULL WHERE id = $1::uuid', [t.id, tr.id]);
    }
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
    return misses;
  });
  if (failed.length) throw new Error(`Fee payout not sent yet (${failed.join('; ')}).`);
}

const SHARE_UNKNOWN = 'Stripe did not answer when this share was sent, so it may already have gone. Check it in Stripe; it is not sent again from here.';
const SHARE_RETRYING = "This share is still being sent by Stripe's own retries.";
const SHARE_NOWHERE = 'There is no Stripe account to send it to yet.';

/**
 * The owner's Resend (or an admin's), for the shares of a paid fee that are
 * owed and certainly never made: one Stripe refused for good, and one that
 * had nowhere to go. Each takes the stylist's or the salon's account as it
 * is now (they may have connected or fixed it since) and a fresh key,
 * fee-<id>-<kind>-r<n>, kept on the row: Stripe answers a key reused with
 * other figures (a new amount after a refund, a new account) with an error,
 * and keeps a refusal under its key for a day. A row Resend keyed whose
 * send never happened goes under that same key.
 *
 * A share whose outcome is unknown (the answer was lost, so the transfer may
 * exist) is never sent from here: past Stripe's 24 hours its key no longer
 * protects it, and a second send would pay twice. It stays with Stripe's own
 * webhook retries, and the reply says why it was not sent, so a person can
 * check Stripe. Nothing goes while the fee is disputed.
 *
 * Returns { fee, notSent: [{ share, reason }] }.
 */
export async function resendFee(tenant, user, feeId) {
  if (!seesAll(user)) throw new HttpError(403, 'Only the salon owner or an admin can send a payout again.');
  if (!UUID.test(String(feeId || ''))) throw new HttpError(404, 'No such fee.');
  const { send, notSent } = await transaction(async (c) => {
    const fee = await lockFeeRow(c, 'id = $1::uuid AND tenant_id = $2::uuid', [feeId, tenant.id]);
    if (!fee) throw new HttpError(404, 'No such fee.');
    if (fee.stripe_fee_cents == null || FROZEN.includes(fee.status)) {
      throw new HttpError(409, 'Nothing from this fee can be paid out now.', 'FEE_STATE');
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
      if (t.send_error || !t.destination) {
        const destination = (t.kind === 'stylist' ? stylist?.account : salon.account) || t.destination;
        if (!destination) { skipped.push({ share: t.kind, reason: SHARE_NOWHERE }); continue; }
        const n = t.resend_n + 1;
        await c.query(
          `UPDATE fee_transfers SET destination = $2::text, send_error = NULL, resend_n = $3::int, send_key = $4::text
            WHERE id = $1::uuid`,
          [t.id, destination, n, `fee-${fee.id}-${t.kind}-r${n}`]);
        ids.push(t.id);
      } else if (t.send_key && !t.send_unknown) {
        // Keyed by an earlier Resend whose send never happened.
        ids.push(t.id);
      } else {
        skipped.push({ share: t.kind, reason: t.send_unknown ? SHARE_UNKNOWN : SHARE_RETRYING });
      }
    }
    return { send: ids, notSent: skipped };
  });
  if (send.length) {
    try {
      await sendTransfers(feeId, { only: send });
    } catch (err) {
      console.error('fee resend: no clear answer from Stripe', feeId, err.message);
      throw new HttpError(502, 'Stripe did not answer, so a share may or may not have gone. Check it in Stripe before anything else.');
    }
  }
  return { fee: await getFee(tenant, user, feeId), notSent };
}

// ── Refunds ──────────────────────────────────────────────────────────────

/**
 * Books a refund of `refundCents` on a fee whose row the caller holds
 * locked: each transfer reversed in proportion (reversalsFor), the rent and
 * any platform payoff owed again in proportion, the Stripe fee kept on the
 * refunded part charged to the stylist (Luis, 2026-11-23: always theirs,
 * taken from their next payout), and the fee's refunded total. The reversal
 * keys carry the refunded total after this refund, so a retry of the same
 * refund reverses nothing twice.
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
    // A share never sent (no destination, or refused) is simply owed for less.
    if (t.transfer_id) {
      await reverseTransfer({ transfer: t.transfer_id, amountCents: cents, idempotencyKey: `fee-${fee.id}-reverse-${t.kind}-${after}` });
    }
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
 * charge.refunded webhook books it with the same reversal keys.
 */
export async function refundFee(tenant, user, feeId, amountCents) {
  if (!seesAll(user)) throw new HttpError(403, 'Only the salon owner or an admin can refund a fee.');
  if (!UUID.test(String(feeId || ''))) throw new HttpError(404, 'No such fee.');
  if (!Number.isInteger(amountCents) || amountCents <= 0) {
    throw new HttpError(400, 'Enter how much to refund, in cents, more than zero.');
  }
  const timeZone = tenant.timezone || 'UTC';
  const out = await transaction(async (c) => {
    const fee = await lockFeeRow(c, 'id = $1::uuid AND tenant_id = $2::uuid', [feeId, tenant.id]);
    if (!fee) throw new HttpError(404, 'No such fee.');
    if (!['succeeded', 'refunded'].includes(fee.status) || fee.stripe_fee_cents == null || !fee.charge_id) {
      throw new HttpError(409, 'Only a paid fee can be refunded.', 'FEE_STATE');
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
  if (out.already) throw new HttpError(409, 'That refund already went through.', 'REFUND_DONE');
  if (out.lost) {
    throw new HttpError(502, 'Stripe did not answer. Try again in a moment: the app checks with Stripe first, so the client is never refunded twice.');
  }
  if (out.unbooked) {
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
  return transaction(async (c) => {
    const fee = await lockFeeRow(c, 'charge_id = $1::text OR ($2::text IS NOT NULL AND payment_intent_id = $2::text)', [charge.id, pi]);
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
}

// ── Disputes ─────────────────────────────────────────────────────────────

/** What a lost dispute cost: the fees on its balance transactions, as Stripe reports them. */
async function disputeCost(dispute) {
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
  const out = await transaction(async (c) => {
    const fee = await lockFeeRow(c,
      '($1::text IS NOT NULL AND charge_id = $1::text) OR ($2::text IS NOT NULL AND payment_intent_id = $2::text)',
      [chargeId, pi]);
    if (!fee) return { result: 'ignored' };
    if (!lost && !won) {
      if (FROZEN.includes(fee.status)) return { result: 'already' };
      await c.query(
        "UPDATE fee_charges SET status = 'disputed', charge_id = COALESCE(charge_id, $2::text) WHERE id = $1::uuid",
        [fee.id, chargeId]);
      return { result: 'disputed' };
    }
    if (won) {
      if (fee.status !== 'disputed') return { result: 'already' };
      // Never settled (its success not heard yet): back to waiting for it.
      await c.query(
        `UPDATE fee_charges SET status = CASE WHEN stripe_fee_cents IS NULL THEN 'charging'
                                              WHEN refunded_cents >= amount_cents THEN 'refunded'
                                              ELSE 'succeeded' END
          WHERE id = $1::uuid`,
        [fee.id]);
      return { result: 'won', feeId: fee.id };
    }
    if (fee.status === 'dispute_lost') return { result: 'already' };
    const { rows: transfers } = await c.query(
      'SELECT * FROM fee_transfers WHERE fee_charge_id = $1::uuid ORDER BY kind FOR UPDATE', [fee.id]);
    let rent = 0;
    for (const t of transfers) {
      const left = t.amount_cents - t.reversed_cents;
      if (left <= 0) continue;
      if (t.transfer_id) {
        await reverseTransfer({ transfer: t.transfer_id, amountCents: left, idempotencyKey: `fee-${fee.id}-dispute-${t.kind}` });
      }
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
    return { result: 'lost' };
  });
  if (out.feeId) await sendTransfers(out.feeId);
  return out.result;
}
