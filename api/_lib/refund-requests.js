/**
 * Every refund is reviewed first (RJ, 2026-12-17): a ticket's payment or a
 * no-show or late-cancel fee.
 *
 *   ask       anyone who can open the ticket (or sees the fee), the owner
 *             included: an amount and a reason. Nothing moves.
 *   approve   the owner or an admin, in Money, Fees to review. The only way a
 *             refund is made; refundVisit and refundFee make it, under their
 *             own locks, as they always did.
 *   decline   the owner or an admin. The payment stays as it is.
 *
 * Approving is safe to press twice: the refund is made against the refunded
 * total written on the request when it was asked, which those two functions
 * refuse once it has moved, and one Approve at a time holds the request
 * (`busy_until`). If Stripe's answer is lost the request stays waiting and
 * cannot be declined until the next Approve has found out what happened.
 */
import { UNIQUE_VIOLATION, query, transaction } from './db.js';
import { ensureSchema } from './ensure-schema.js';
import { UUID } from './fees.js';
import { HttpError } from './http.js';
import { chairIds, chairOf, inChair, seesAll } from './scope.js';
import { refundFee } from './settlement.js';
import { refundVisit } from './visit-pay.js';

const BUSY_SECONDS = 70;          // longer than the function may run (vercel.json: 60)
const REASON_MAX = 300;
const NO_TABLE = '42P01';

const dollars = (cents) => `$${(cents / 100).toFixed(2)}`;
const notFound = () => new HttpError(404, 'No such refund request.');

/** What was asked, as it stands against its payment now. */
const ROWS = `
  SELECT r.*, a.ref, a.stylist_id, s.name AS stylist, COALESCE(NULLIF(c.name, ''), a.guest_name) AS client,
         COALESCE(p.refunded_cents, f.refunded_cents) AS refunded_cents,
         COALESCE(p.service_cents + p.tip_cents, f.amount_cents) AS total_cents,
         COALESCE(p.refund_target_cents, f.refund_target_cents) AS target_cents,
         COALESCE(p.method, 'card') AS method, f.kind AS fee_kind,
         CASE WHEN p.id IS NULL THEN a.card_brand ELSE p.card_brand END AS brand,
         CASE WHEN p.id IS NULL THEN a.card_last4 ELSE p.card_last4 END AS last4
    FROM refund_requests r
    JOIN appointments a ON a.id = r.appointment_id
    LEFT JOIN stylists s ON s.id = a.stylist_id
    LEFT JOIN contacts c ON c.id = a.contact_id
    LEFT JOIN visit_payments p ON p.id = r.visit_payment_id
    LEFT JOIN fee_charges f ON f.id = r.fee_charge_id`;

const view = (r) => ({
  id: r.id,
  kind: r.fee_charge_id ? 'fee' : 'visit',
  paymentId: r.visit_payment_id,
  feeId: r.fee_charge_id,
  feeKind: r.fee_kind,
  ref: r.ref,
  client: r.client,
  stylist: r.stylist,
  method: r.method,
  card: r.method === 'card' && r.last4 ? { brand: r.brand, last4: r.last4 } : null,
  amountCents: r.amount_cents,
  totalCents: r.total_cents,
  refundedCents: r.refunded_cents,
  reason: r.reason,
  status: r.status,
  askedBy: r.asked_by_name,
  askedAt: r.asked_at,
  decidedBy: r.status === 'pending' ? null : r.decided_by_name,
  decidedAt: r.status === 'pending' ? null : r.decided_at,
  // Approved, and Stripe's answer was lost: Approve again finds out.
  checking: r.status === 'pending' && r.tried,
  // Another refund was made since it was asked, so this one no longer fits.
  stale: r.status === 'pending' && !r.tried && r.refunded_cents !== r.refunded_before_cents,
});

/** A read that a database without the table yet (a tab open across a deploy) answers with nothing. */
async function rowsOf(where, params) {
  try {
    return (await query(`${ROWS} ${where}`, params)).rows;
  } catch (err) {
    if (err.code === NO_TABLE) return [];
    throw err;
  }
}

/**
 * An approved refund whose answer was lost, and which Stripe has since
 * confirmed (charge.refunded, or the next Approve): the request is approved,
 * by whoever pressed it.
 */
async function settle(where, params) {
  try {
    await query(
      `UPDATE refund_requests r SET status = 'approved', decided_at = now(), busy_until = NULL, tried = false
        WHERE r.status = 'pending' AND r.tried AND ${where}
          AND COALESCE((SELECT p.refunded_cents FROM visit_payments p WHERE p.id = r.visit_payment_id),
                       (SELECT f.refunded_cents FROM fee_charges f WHERE f.id = r.fee_charge_id))
              >= r.refunded_before_cents + r.amount_cents`, params);
  } catch (err) {
    if (err.code !== NO_TABLE) throw err;
  }
}

/** The requests on one visit, newest first, for its ticket. */
export async function refundsForVisit(tenant, ref) {
  await settle('r.appointment_id = (SELECT id FROM appointments WHERE tenant_id = $1::uuid AND ref = $2::text)', [tenant.id, ref]);
  return (await rowsOf('WHERE r.tenant_id = $1::uuid AND a.ref = $2::text ORDER BY r.asked_at DESC, r.id', [tenant.id, ref])).map(view);
}

/**
 * Fees to review: `pending`, oldest first, or `recent`, the newest decision
 * first. The owner and admins see every one, anyone else their own chair's.
 */
export async function listRefunds(tenant, user, which) {
  const chair = await chairOf(user);
  if (chair && !chair.ids.length) return [];
  await settle('r.tenant_id = $1::uuid', [tenant.id]);
  const pending = which !== 'recent';
  return (await rowsOf(
    `WHERE r.tenant_id = $1::uuid AND ($2::uuid[] IS NULL OR a.stylist_id = ANY($2::uuid[]))
       AND r.status ${pending ? '=' : '<>'} 'pending'
     ORDER BY ${pending ? 'r.asked_at ASC' : 'r.decided_at DESC'}, r.id LIMIT 200`,
    [tenant.id, chairIds(chair)])).map(view);
}

/** The amount, the figure the screen showed and the reason, each checked before anything is looked up. */
function asked({ amountCents, expectedRefundedCents, reason }) {
  if (!Number.isInteger(amountCents) || amountCents <= 0) throw new HttpError(400, 'Enter how much to refund, more than zero.');
  if (!Number.isInteger(expectedRefundedCents) || expectedRefundedCents < 0) {
    throw new HttpError(400, 'Say how much was already refunded when the amount was chosen.');
  }
  const why = typeof reason === 'string' ? reason.trim() : '';
  // A tab from before 2026-12-17 sends none: its Refund made the refund at once.
  if (!why) throw new HttpError(400, 'Say why, so the owner can review it. If there is no box for a reason, reload the page.', 'NO_REASON');
  if (why.length > REASON_MAX) throw new HttpError(400, `Keep the reason under ${REASON_MAX} characters.`);
  return { amountCents, shown: expectedRefundedCents, why };
}

/** Writes the request against the payment it has locked. */
async function write(c, tenant, user, { payment = null, fee = null, appointmentId, refunded, total, ask }) {
  if (refunded !== ask.shown) {
    throw new HttpError(409, `${dollars(refunded)} is now refunded, not ${dollars(ask.shown)}. Check the amount and try again.`, 'REFUND_CHANGED');
  }
  if (ask.amountCents > total - refunded) throw new HttpError(400, `At most ${dollars(total - refunded)} can still be refunded.`);
  try {
    const { rows: [r] } = await c.query(
      `INSERT INTO refund_requests (tenant_id, appointment_id, visit_payment_id, fee_charge_id, amount_cents,
                                    refunded_before_cents, reason, asked_by, asked_by_name)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::int, $6::int, $7::text, $8::uuid, $9::text) RETURNING id`,
      [tenant.id, appointmentId, payment, fee, ask.amountCents, refunded, ask.why, user.id, user.name || user.email]);
    return r.id;
  } catch (err) {
    if (err.code === UNIQUE_VIOLATION) throw new HttpError(409, 'A refund of this payment is already waiting for review.', 'REFUND_WAITING');
    throw err;
  }
}
const one = async (id) => view((await rowsOf('WHERE r.id = $1::uuid', [id]))[0]);

/** Asks for a ticket's payment to be refunded. The caller has checked the ticket is theirs to open. */
export async function askVisitRefund(tenant, user, ref, body) {
  if (!UUID.test(String(body.payment || ''))) throw new HttpError(404, 'No such payment.');
  const ask = asked(body);
  await ensureSchema();
  const id = await transaction(async (c) => {
    const { rows: [p] } = await c.query(
      `SELECT p.* FROM visit_payments p JOIN appointments a ON a.id = p.appointment_id
        WHERE p.id = $1::uuid AND p.tenant_id = $2::uuid AND a.ref = $3::text FOR UPDATE OF p`, [body.payment, tenant.id, ref]);
    if (!p) throw new HttpError(404, 'No such payment.');
    if (p.status !== 'paid' || (p.method === 'card' && !p.charge_id)) {
      throw new HttpError(409, p.status === 'disputed' ? 'This payment is disputed, so it cannot be refunded here.' : 'Only a paid visit can be refunded.', 'PAYMENT_STATE');
    }
    return write(c, tenant, user, {
      payment: p.id, appointmentId: p.appointment_id, refunded: p.refunded_cents, total: p.service_cents + p.tip_cents, ask,
    });
  });
  return { ok: true, refund: await one(id) };
}

/** Asks for a paid no-show or late-cancel fee to be refunded, by anyone who sees the fee. */
export async function askFeeRefund(tenant, user, feeId, body) {
  const none = () => new HttpError(404, 'No such fee.');
  if (!UUID.test(String(feeId || ''))) throw none();
  const ask = asked(body);
  const chair = await chairOf(user);
  const id = await transaction(async (c) => {
    const { rows: [f] } = await c.query(
      `SELECT f.*, a.stylist_id AS booked_with FROM fee_charges f JOIN appointments a ON a.id = f.appointment_id
        WHERE f.id = $1::uuid AND f.tenant_id = $2::uuid FOR UPDATE OF f`, [feeId, tenant.id]);
    if (!f || !inChair(chair, f.booked_with)) throw none();
    if (f.status !== 'succeeded' || f.stripe_fee_cents == null || !f.charge_id) {
      throw new HttpError(409, 'Only a paid fee can be refunded.', 'FEE_STATE');
    }
    return write(c, tenant, user, { fee: f.id, appointmentId: f.appointment_id, refunded: f.refunded_cents, total: f.amount_cents, ask });
  });
  return { ok: true, refund: await one(id) };
}

const CHANGED = 'Another refund of this payment was made after this one was asked for. Nothing more was refunded. Decline this one, and ask again if it is still needed.';
const decided = (r) => new HttpError(409, `This refund was already ${r.status}${r.decided_by_name ? ` by ${r.decided_by_name}` : ''}.`, 'REFUND_STATE');

async function load(tenant, id) {
  const [r] = await rowsOf('WHERE r.id = $1::uuid AND r.tenant_id = $2::uuid', [id, tenant.id]);
  if (!r) throw notFound();
  return r;
}

async function approve(tenant, user, id) {
  let r = await load(tenant, id);
  if (r.status !== 'pending') throw decided(r);
  if (!r.tried && r.refunded_cents !== r.refunded_before_cents) throw new HttpError(409, CHANGED, 'REFUND_CHANGED');
  // One Approve at a time, and from here it counts as tried until it is known.
  const { rowCount } = await query(
    `UPDATE refund_requests SET busy_until = now() + make_interval(secs => $2::int), tried = true, decided_by = $3::uuid, decided_by_name = $4::text
      WHERE id = $1::uuid AND status = 'pending' AND (busy_until IS NULL OR busy_until < now())`,
    [id, BUSY_SECONDS, user.id, user.name || user.email]);
  if (!rowCount) {
    r = await load(tenant, id);
    if (r.status !== 'pending') throw decided(r);
    throw new HttpError(409, 'This refund is already being made. Check again in a moment.', 'REFUND_BUSY');
  }
  let failed = null;
  try {
    if (r.fee_charge_id) await refundFee(tenant, user, r.fee_charge_id, r.amount_cents, r.refunded_before_cents);
    else {
      await refundVisit(tenant, user, r.ref, {
        payment: r.visit_payment_id, amountCents: r.amount_cents, expectedRefundedCents: r.refunded_before_cents,
      });
    }
  } catch (err) {
    failed = err;
  }
  await settle('r.id = $1::uuid', [id]);
  r = await load(tenant, id);
  if (r.status === 'approved') {
    // Made, with something still to finish (taking it back from the payouts): said, not refused.
    const notice = failed && failed.code !== 'REFUND_DONE' && failed instanceof HttpError ? failed.message : null;
    return { ok: true, refund: view(r), ...(notice ? { notice } : {}) };
  }
  // Not made, as far as is known. Only an answer lost on the way leaves a
  // refund on its way (refund_target_cents); anything the app cannot read as
  // a plain refusal is treated as one that may have gone.
  const unknown = !(failed instanceof HttpError) || r.target_cents != null;
  await query(
    `UPDATE refund_requests SET busy_until = NULL, tried = $2::boolean,
            decided_by = CASE WHEN $2::boolean THEN decided_by END, decided_by_name = CASE WHEN $2::boolean THEN decided_by_name END
      WHERE id = $1::uuid AND status = 'pending'`, [id, unknown]);
  if (['REFUND_DONE', 'REFUND_CHANGED'].includes(failed?.code)) throw new HttpError(409, CHANGED, 'REFUND_CHANGED');
  throw failed || new HttpError(502, 'The refund could not be confirmed. Press Approve again: the app checks with Stripe first.');
}

async function decline(tenant, user, id) {
  await settle('r.id = $1::uuid', [id]);
  const { rowCount } = await query(
    `UPDATE refund_requests SET status = 'declined', decided_at = now(), decided_by = $3::uuid, decided_by_name = $4::text
      WHERE id = $1::uuid AND tenant_id = $2::uuid AND status = 'pending' AND NOT tried`,
    [id, tenant.id, user.id, user.name || user.email]);
  const r = await load(tenant, id);
  if (rowCount) return { ok: true, refund: view(r) };
  if (r.status !== 'pending') throw decided(r);
  throw new HttpError(409,
    'This refund was approved and Stripe has not said yet whether it went through. Press Approve again to find out.', 'REFUND_CHECKING');
}

const DECISIONS = { approve, decline };

/** The owner's or an admin's decision on a request. */
export async function decideRefund(tenant, user, id, action) {
  if (!Object.hasOwn(DECISIONS, String(action))) throw new HttpError(400, 'Choose approve or decline.');
  if (!seesAll(user)) throw new HttpError(403, 'Only the salon owner or an admin can approve or decline a refund.');
  if (!UUID.test(String(id || ''))) throw notFound();
  return DECISIONS[action](tenant, user, id);
}
