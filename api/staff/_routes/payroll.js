/**
 * GET  /api/staff/payroll: the signed-in person's Payroll: their earned
 *      income still to be paid (the balance), every visit it was earned
 *      from (`earnings`), their Stripe account's state, and their cash outs.
 *      The owner also gets the team's cash outs.
 * POST /api/staff/payroll {action: 'connect'}: a Stripe onboarding link for
 *      their own Express account (made on the first connect).
 * POST /api/staff/payroll {action: 'dashboard'}: a link into it.
 *
 * Somebody still setting up their account may connect too (onboarding's
 * optional "How you get paid" step, asked for 2026-12-09): GET answers them
 * with their Stripe state alone, and 'connect' is the one action they may
 * take. Everything else waits until they finish, as every other endpoint
 * makes them wait (ONBOARDING).
 * POST /api/staff/payroll {action: 'cashout', amount?}: pay out the whole
 *      balance, or `amount` dollars of it (Partial Cashout), by Stripe.
 *
 * Asked for 2026-11-05, replacing the request-and-mark-paid cash out of
 * 2026-11-04. What keeps it safe is all here, not in the console:
 *
 * - The money only ever goes to the account stored on the person's own
 *   login. Nothing the browser sends names an account.
 * - The amount is checked against the balance inside a transaction that
 *   locks the person's row, and the cash out is written as 'processing'
 *   before Stripe is called, so it already counts against the balance: two
 *   taps or two tabs cannot pay the same money twice.
 * - The transfer is sent with the cash out's id as Stripe's idempotency
 *   key, so a retry returns the same transfer rather than a second one.
 * - It is 'paid' only once the transfer has been read back from Stripe and
 *   matches (amount, currency, destination, not reversed). The console
 *   shows its confetti only on that answer. Stripe refusing to make it is
 *   'failed' with Stripe's reason, and the money is back in the balance.
 *   Anything that leaves it unknown whether the transfer exists stays
 *   'processing', its money held, until Stripe is asked (settleStuck).
 *
 * The balance is visit-money.js's ledger, and only what Cash Out may pay
 * (Chief, 2026-12-07, before payouts go on for anyone): the person's share
 * of card tickets charged from go-live (PAYOUTS_FROM) forward, and pay the
 * owner adds from then on, less the cash outs made from it. Past visits,
 * booked or paid in cash, and anything before go-live never read as owed,
 * whichever way TICKET_CHECKOUT is set. Until 2026-12-07 the balance was the
 * booked value of every past kept visit when checkout was off: hundreds of
 * dollars the salon never took by card.
 *
 * The first cash out is $1 at most (Chief): Cash Me Out pays $1 and a larger
 * Partial Cashout is refused, until a cash out has been paid from the new
 * balance. It proves the money reaches the person's bank before any more is
 * sent there.
 *
 * Pay the owner adds for somebody without a chair (TICKET_CHECKOUT on):
 *   POST {action: 'staff-pay', staffId, amountCents, note, requestId}
 *   POST {action: 'staff-pay-undo', entryId}   (the owner and admins)
 */
import { assertSameOrigin, needsOnboarding, requireStaff } from '../../_lib/auth.js';
import { query, transaction } from '../../_lib/db.js';
import { approveRefusal, decidingChairIds } from '../../_lib/fees.js';
import { HttpError, handler, json, readJson } from '../../_lib/http.js';
import { seesAll } from '../../_lib/scope.js';
import {
  StripeError, accountLink, accountState, createAccount, createTransfer, findTransfer, getAccount, getTransfer, loginLink,
  payoutsOn,
} from '../../_lib/stripe.js';
import { tenantForUser } from '../../_lib/tenant.js';
import { addStaffPay, balanceRows, ledgerBalance, staffPay, ticketCheckoutOn, undoStaffPay } from '../../_lib/visit-money.js';
import { catchUpChairs } from '../../_lib/visit-pay.js';

const MIN_CENTS = 100;            // $1: below that a bank transfer is not worth making
const MAX_CENTS = 5000000;        // $50,000 in one go; a typo guard, not a policy

/** What Cash Out may pay, less what is paid out or on its way. `db` may be a transaction's client. */
export async function balanceOf(user, db = null) {
  const { stylistId, ...balance } = await ledgerBalance(user, db);
  return balance;
}

/** Every ticket and added pay behind the balance, newest first, adding up to it. */
export const earningsOf = (user) => balanceRows(user);

async function storedAccount(user) {
  const { rows } = await query(
    "SELECT to_jsonb(s) ->> 'stripe_account_id' AS acct, email, name FROM staff_users s WHERE id = $1::uuid",
    [user.id],
  );
  return rows[0] || {};
}

async function stripeOf(acctId) {
  if (!payoutsOn()) return { configured: false, connected: false, ready: false };
  if (!acctId) return { configured: true, connected: false, ready: false };
  try {
    return { configured: true, ...accountState(await getAccount(acctId)) };
  } catch (err) {
    console.error('payroll: account read failed', err.code || err.status || err.message);
    return { configured: true, connected: false, ready: false, error: 'Stripe did not answer. Try again in a minute.' };
  }
}

async function history(user, everyone) {
  const { rows } = await query(
    `SELECT r.id, r.staff_name, r.amount_cents, r.note, r.status, r.created_at, r.decided_at,
            to_jsonb(r) ->> 'error' AS error, to_jsonb(r) ->> 'stripe_transfer_id' AS transfer,
            r.staff_user_id
       FROM cashout_requests r
      WHERE r.tenant_id = $1::uuid AND ($2::uuid IS NULL OR r.staff_user_id = $2::uuid)
      ORDER BY r.created_at DESC LIMIT 60`,
    [user.tenant_id, everyone ? null : user.id],
  ).catch((err) => { if (err.code === '42P01') return { rows: [] }; throw err; });
  return rows.map((r) => ({
    id: r.id,
    name: r.staff_name,
    mine: String(r.staff_user_id) === String(user.id),
    amountCents: r.amount_cents,
    status: r.status,
    via: r.transfer ? 'stripe' : 'manual',
    error: r.status === 'failed' ? (r.error || 'Stripe refused it.') : null,
    note: r.note || '',
    at: r.created_at,
    decidedAt: r.decided_at,
  }));
}

function appUrl(req) {
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '');
  const local = /^(localhost|127\.0\.0\.1)(:|$)/.test(host);
  const base = `${local ? 'http' : 'https'}://${host}${host.startsWith('app.') ? '' : '/staff'}`;
  return `${base}/settings?tab=money`;
}

/** Stripe's reason, said for a person. */
function said(err) {
  if (err instanceof StripeError) {
    if (err.code === 'balance_insufficient') {
      return 'The salon\'s Stripe balance is too low to pay this right now, so nothing was paid. Let the owner know, or try a smaller amount later.';
    }
    if (err.code === 'not_configured') return err.message;
    return `Stripe said: ${err.message}`;
  }
  return 'Stripe did not answer, so nothing was paid. Try again in a minute.';
}

async function cashOut(user, tenant, body) {
  if (!payoutsOn()) throw new HttpError(503, 'Payouts are not switched on for the salon yet.', 'NOT_CONFIGURED');
  const { acct } = await storedAccount(user);
  if (!acct) throw new HttpError(409, 'Connect your Stripe account first, so the money has somewhere to go.', 'NO_ACCOUNT');
  const state = await stripeOf(acct);
  if (!state.ready) {
    throw new HttpError(409, state.error || 'Stripe still needs a few details from you before it can pay you. Finish setting up your Stripe account.', 'NEEDS_INFO');
  }

  // Reserve the money first. The row lock on the person makes two cash outs
  // at once take turns, and the second sees the first's 'processing' row.
  const partial = body.amount !== undefined && body.amount !== null && body.amount !== '';
  const row = await transaction(async (db) => {
    await db.query('SELECT id FROM staff_users WHERE id = $1::uuid FOR UPDATE', [user.id]);
    // The chair holds the balance, and an owner's chair (matched by first
    // name) can be another login's too: its cash outs take turns as well.
    const chairs = await decidingChairIds(db, user);
    if (chairs.length) await db.query('SELECT id FROM stylists WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [chairs]);
    const bal = await balanceOf(user, db);
    // A first cash out still on its way holds the whole cap: nothing more
    // goes to that bank until Stripe has said the first arrived.
    if (bal.capCents === 0 && bal.availableCents > 0) {
      throw new HttpError(400, 'Your first cash out is still on its way. Once it has been paid, you can cash out the rest.', 'FIRST_PENDING');
    }
    // Cash Me Out while the first cash out is capped pays the cap.
    const whole = bal.capCents == null ? bal.availableCents : Math.min(bal.availableCents, bal.capCents);
    const cents = partial ? Math.round(Number(body.amount) * 100) : whole;
    if (!partial && cents <= 0) throw new HttpError(400, 'There is nothing to cash out yet.');
    if (!Number.isFinite(cents) || cents <= 0) throw new HttpError(400, 'Type the amount in dollars, like 50 or 50.25.');
    if (cents < MIN_CENTS) throw new HttpError(400, bal.availableCents < MIN_CENTS ? 'There is nothing to cash out yet.' : 'The smallest cash out is $1.00.');
    if (cents > MAX_CENTS) throw new HttpError(400, 'That is more than one cash out can be. Try a smaller amount.');
    if (cents > bal.availableCents) {
      throw new HttpError(400, `That is more than your balance of $${(bal.availableCents / 100).toFixed(2)}.`, 'OVER_BALANCE');
    }
    if (bal.capCents != null && cents > bal.capCents) {
      throw new HttpError(400, `Your first cash out can be $${(bal.capCents / 100).toFixed(2)} at most, to check the money reaches your Stripe account. Once Stripe has sent it there, you can cash out the rest.`, 'FIRST_CAP');
    }
    const { rows } = await db.query(
      `INSERT INTO cashout_requests (tenant_id, staff_user_id, staff_name, amount_cents, note, status)
       VALUES ($1::uuid, $2::uuid, $3::text, $4::int, $5::text, 'processing') RETURNING id`,
      [tenant.id, user.id, user.name || user.email, cents, partial ? 'Partial cashout' : 'Cash out'],
    );
    await db.query('UPDATE cashout_requests SET from_ledger = true, stylist_id = $2::uuid WHERE id = $1::uuid', [rows[0].id, chairs[0] || null]);
    return { id: rows[0].id, cents };
  });

  const unknown = () => new HttpError(502, 'Stripe did not give a clear answer, so that money is held while we check. Open Payroll again in a few minutes: it will show as paid, or be back in your balance.', 'STRIPE_UNKNOWN');
  const fail = async (message) => {
    await query(
      "UPDATE cashout_requests SET status = 'failed', error = $2::text, decided_at = now() WHERE id = $1::uuid",
      [row.id, message.slice(0, 500)],
    );
  };
  let sent;
  try {
    sent = await createTransfer({
      amountCents: row.cents,
      destination: acct,
      idempotencyKey: `cashout-${row.id}`,
      group: `cashout-${row.id}`,
      description: `${tenant.name || 'Salon'} payroll: ${user.name || user.email}`,
      metadata: { cashout_id: row.id, staff_user_id: user.id, tenant_id: tenant.id },
    });
  } catch (err) {
    console.error('payroll: transfer failed', err.code || err.status || err.message);
    // Only a plain no gives the money back. A timeout or a 5xx may have come
    // after Stripe made the transfer, and the next Cash Out is a new one with
    // a new key: the money stays reserved rather than paid twice.
    if (!approveRefusal(err)) throw unknown();
    const message = said(err);
    await fail(message);
    throw new HttpError(402, message, 'STRIPE_REFUSED');
  }
  // Read back from Stripe, not trusted from the create's reply alone. From
  // here a transfer may exist, so nothing below gives the money back.
  let transfer;
  try {
    transfer = sent?.id ? await getTransfer(sent.id) : null;
  } catch (err) {
    console.error('payroll: transfer not read back', row.id, err.code || err.status || err.message);
    throw unknown();
  }
  const ok = transfer && transfer.id && transfer.amount === row.cents && transfer.currency === 'usd'
    && transfer.destination === acct && !transfer.reversed;
  if (!ok) {
    console.error('payroll: transfer does not match its cash out', row.id, transfer?.id);
    throw new HttpError(502, 'Stripe\'s record of the transfer did not match, so it was not marked paid, and that money is held. Ask the owner to check it in Stripe.', 'STRIPE_MISMATCH');
  }
  await query(
    `UPDATE cashout_requests SET status = 'paid', stripe_transfer_id = $2::text, decided_at = now(), error = NULL
      WHERE id = $1::uuid`,
    [row.id, transfer.id],
  );
  return {
    ok: true,
    verified: true,
    id: row.id,
    amountCents: row.cents,
    transferId: transfer.id,
    balance: await balanceOf(user),
  };
}

/**
 * A cash out left 'processing' because Stripe's answer was lost (a
 * timeout): look its transfer up by group, never send it again. Found and
 * matching, it is paid; not there after ten minutes, it never happened, and
 * the money goes back to the balance. Run when Payroll opens.
 */
async function settleStuck(user) {
  if (!payoutsOn()) return;
  const { rows } = await query(
    `SELECT r.id, r.amount_cents, r.created_at < now() - interval '10 minutes' AS old,
            to_jsonb(s) ->> 'stripe_account_id' AS acct
       FROM cashout_requests r JOIN staff_users s ON s.id = r.staff_user_id
      WHERE r.staff_user_id = $1::uuid AND r.status = 'processing' AND r.created_at < now() - interval '2 minutes'`,
    [user.id],
  ).catch(() => ({ rows: [] }));
  for (const r of rows) {
    try {
      const t = await findTransfer(`cashout-${r.id}`);
      if (t && t.amount === r.amount_cents && t.destination === r.acct && !t.reversed) {
        await query("UPDATE cashout_requests SET status = 'paid', stripe_transfer_id = $2::text, decided_at = now() WHERE id = $1::uuid", [r.id, t.id]);
      } else if (!t && r.old) {
        await query("UPDATE cashout_requests SET status = 'failed', error = $2::text, decided_at = now() WHERE id = $1::uuid",
          [r.id, 'Stripe never made this transfer, so nothing was paid. The amount is back in your balance.']);
      }
    } catch (err) {
      console.error('payroll: settling a held cash out failed', err.code || err.message);
    }
  }
}

export default handler({
  async GET(req, res) {
    const user = await requireStaff(req, null, { onboarding: true });
    // Setting up: only whether their own Stripe is connected, for the step.
    if (needsOnboarding(user)) return json(res, 200, { stripe: await stripeOf((await storedAccount(user)).acct) });
    await settleStuck(user);
    if (ticketCheckoutOn()) await catchUpChairs(user);
    const { acct } = await storedAccount(user);
    const [balance, stripe, mine, earnings] = await Promise.all([
      balanceOf(user), stripeOf(acct), history(user, false), earningsOf(user),
    ]);
    const owner = seesAll(user);
    return json(res, 200, {
      balance,
      // What the earned income is made of, for the cash-out window.
      earnings,
      stripe,
      history: mine,
      // The owner sees the team's payouts too, and settles the manual
      // requests left from before Stripe.
      team: owner ? await history(user, true) : null,
      canDecide: owner,
      // Always the ledger's figures now; added pay only while checkout is on.
      ledger: true,
      staffPay: ticketCheckoutOn() && owner ? await staffPay(await tenantForUser(user)) : null,
    });
  },

  async POST(req, res) {
    assertSameOrigin(req);
    const user = await requireStaff(req, null, { onboarding: true });
    const tenant = await tenantForUser(user);
    const body = await readJson(req);
    const action = String(body.action || '');
    if (needsOnboarding(user) && action !== 'connect') {
      throw new HttpError(403, 'Finish setting up your account first.', 'ONBOARDING');
    }

    if (action === 'connect') {
      if (!payoutsOn()) throw new HttpError(503, 'Payouts are not switched on for the salon yet.', 'NOT_CONFIGURED');
      let { acct, email, name } = await storedAccount(user);
      if (!acct) {
        const made = await createAccount({ email, name, staffUserId: user.id, tenantId: tenant.id })
          .catch((err) => { throw new HttpError(502, said(err)); });
        acct = made.id;
        // Only if none was stored meanwhile: a second tab must not orphan the first's account.
        await query(
          "UPDATE staff_users SET stripe_account_id = $2::text WHERE id = $1::uuid AND stripe_account_id IS NULL",
          [user.id, acct],
        );
        acct = (await storedAccount(user)).acct;
      }
      const back = appUrl(req);
      const link = await accountLink(acct, {
        refreshUrl: `${back}&stripe=refresh`, returnUrl: `${back}&stripe=return`,
      }).catch((err) => { throw new HttpError(502, said(err)); });
      return json(res, 200, { url: link.url });
    }

    if (action === 'dashboard') {
      const { acct } = await storedAccount(user);
      if (!acct || !payoutsOn()) throw new HttpError(409, 'Connect your Stripe account first.');
      const link = await loginLink(acct).catch((err) => { throw new HttpError(502, said(err)); });
      return json(res, 200, { url: link.url });
    }

    if (action === 'cashout') return json(res, 200, await cashOut(user, tenant, body));

    if (action === 'staff-pay' || action === 'staff-pay-undo') {
      if (!ticketCheckoutOn()) throw new HttpError(409, 'Adding pay is not switched on yet.', 'CHECKOUT_OFF');
      if (action === 'staff-pay') await addStaffPay(tenant, user, body);
      else await undoStaffPay(tenant, user, body.entryId);
      return json(res, 200, { ok: true, staffPay: await staffPay(tenant) });
    }

    throw new HttpError(400, 'Unknown payroll action.');
  },
});
