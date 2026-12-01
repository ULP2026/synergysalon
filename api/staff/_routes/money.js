/**
 * /api/staff/money: the salon's no-show policy, who bears the Stripe costs,
 * and how each stylist is paid (commission or booth rent).
 *
 *   GET    any staff. The owner and admins get every stylist; anyone else
 *          only their own chair. Never a Stripe call: `hasStripeAccount`
 *          is read from the database. `canEdit` and `canReview` say what
 *          this person may change, and `chargesReady` whether card charges
 *          are switched on at all, so the console follows the server's own
 *          rules instead of guessing them from a role.
 *   GET    ?card=<client id>: the desk's look at that client's card on file
 *          (New appointment's client step, a held ticket): brand and last 4
 *          only, and only when it can be reused (reusableCard): a card
 *          with nowhere to send a code is never offered, and `reason` says
 *          why. A client outside the person's book is 404.
 *   PATCH  owner and admins only (canManageTeam): exactly one of {policy},
 *          {paySettings} or {stylist: slug, arrangement}. Hiding a control
 *          never kept anybody out of the API, so the server is the gate.
 *          Switching the policy ON is refused (409) while card charges are
 *          off: createBooking skips every covered stylist without Stripe,
 *          so it would stop all their bookings, online and at the desk.
 *
 * And the no-show and late-cancel fees up for review (fees.js):
 *   GET    ?fees=pending|recent, or ?fee=<id>: within the person's scope
 *          (the owner every fee, anyone else their own chair's), with
 *          `canReview` saying whether they may act. Outside it is 404.
 *   PATCH  {fee: id, action: 'approve'|'waive'|'retry'}: the owner, admins,
 *          and a manager on their own chair; anyone else 403.
 *   PATCH  {fee: id, action: 'refund', amountCents, expectedRefundedCents}
 *          (the refunded total shown when the amount was chosen; 409 if the
 *          fee's has changed since) and {fee: id, action:
 *          'resend'} (a paid fee's refused or unplaced shares sent again,
 *          with `notSent` saying what was not and why): the owner and
 *          admins only (settlement.js); a manager is 403.
 *
 * Every PATCH reads what it changes under SELECT ... FOR UPDATE in one
 * transaction: two owners saving at once must not each merge onto the same
 * old copy and lose the other's change.
 *
 * The tenant's columns are read through to_jsonb because tenantForUser does
 * not select them (and this still reads before migration 065 has run).
 */
import { assertSameOrigin, canManageTeam, requireStaff } from '../../_lib/auth.js';
import { ensureSchema } from '../../_lib/ensure-schema.js';
import { query, transaction } from '../../_lib/db.js';
import { cardDestination } from '../../_lib/card-codes.js';
import { savedCardFor } from '../../_lib/card-hold.js';
import { UUID, approveFee, decidingChairIds, getFee, listFees, waiveFee } from '../../_lib/fees.js';
import { HttpError, handler, json, readJson } from '../../_lib/http.js';
import { NOSHOW_CHAIRS_SQL } from '../../_lib/noshow-chairs.js';
import {
  EMPTY_POLICY, arrangementFrom, paySettingsFrom, paySettingsPatch, policyFrom, policyPatch,
} from '../../_lib/noshow-policy.js';
import { accrueRent, ledgerDue, salonToday } from '../../_lib/rent.js';
import { assertClientInChair, chairOf, seesAll } from '../../_lib/scope.js';
import { refundFee, resendFee } from '../../_lib/settlement.js';
import { cardFeesOn } from '../../_lib/stripe.js';
import { tenantForUser } from '../../_lib/tenant.js';

const STYLIST_ROW = `s.id, s.tenant_id, s.slug, s.name, s.pay_type, s.stylist_pct, s.rent_cents, s.rent_period,
       to_char(s.rent_starts_on, 'YYYY-MM-DD') AS rent_starts_on,
       to_char(s.rent_accrues_from, 'YYYY-MM-DD') AS rent_accrues_from`;

async function stored(tenant) {
  // With each chair's own fee and whether it has a login (noshow-chairs.js),
  // so the desk reads out what policyFor will store.
  const { rows: [r] } = await query(
    `SELECT to_jsonb(tenants) -> 'noshow_policy' AS policy, to_jsonb(tenants) -> 'pay_settings' AS pay,
            ${NOSHOW_CHAIRS_SQL} AS chairs
       FROM tenants WHERE tenants.id = $1::uuid`,
    [tenant.id],
  );
  return { policy: r?.policy || null, pay: r?.pay || {}, chairs: r?.chairs || {} };
}

async function storedForUpdate(db, tenant) {
  const { rows: [r] } = await db.query(
    `SELECT to_jsonb(t) -> 'noshow_policy' AS policy, to_jsonb(t) -> 'pay_settings' AS pay
       FROM tenants t WHERE t.id = $1::uuid FOR UPDATE`,
    [tenant.id],
  );
  return { policy: r?.policy || null, pay: r?.pay || {} };
}

function arrangementOf(row) {
  if (row.pay_type === 'commission' && row.stylist_pct != null) {
    return { payType: 'commission', stylistPct: Number(row.stylist_pct) };
  }
  if (row.pay_type === 'booth_renter') {
    return {
      payType: 'booth_renter', rentCents: row.rent_cents, rentPeriod: row.rent_period, rentStartsOn: row.rent_starts_on,
    };
  }
  return null;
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
 * The client's card as the desk may see it. Staff read the last 4 back with
 * the client, so they need them; nothing else about the card (never Stripe's
 * id, never where a code would go) leaves the server. The same rule as
 * reusableCard, split so the desk can say why a card cannot be used:
 * 'none' (no card), 'expired', or 'no_destination' (saved before the app
 * kept where to reach the client, so nobody can prove it is them).
 */
async function deskCard(tenant, user, contactId) {
  const notFound = () => new HttpError(404, 'No such client.');
  if (!UUID.test(String(contactId || ''))) throw notFound();
  const { rows } = await query(
    "SELECT (to_jsonb(c) ->> 'card_pm_id') IS NOT NULL AS had FROM contacts c WHERE c.id = $1::uuid AND c.tenant_id = $2::uuid",
    [contactId, tenant.id]);
  if (!rows[0]) throw notFound();
  await assertClientInChair(user, contactId, await chairOf(user));
  const card = await savedCardFor({ query }, contactId);
  if (!card) return { card: null, reason: rows[0].had ? 'expired' : 'none' };
  if (!await cardDestination({ query }, tenant.id, contactId)) return { card: null, reason: 'no_destination' };
  return { card: { brand: card.brand || null, last4: card.last4 || null }, reason: null };
}

export default handler({
  async GET(req, res) {
    assertSameOrigin(req);
    const user = await requireStaff(req);
    const tenant = await tenantForUser(user);
    await ensureSchema();
    const q = new URL(req.url, 'http://localhost').searchParams;
    if (q.has('card')) return json(res, 200, await deskCard(tenant, user, q.get('card')));
    // canReview: whether this person decides any fee (a chair of their own);
    // each fee says whether it is theirs (canDecide).
    const canReview = async () => (await decidingChairIds({ query }, user)).length > 0;
    if (q.has('fee')) return json(res, 200, { fee: await getFee(tenant, user, q.get('fee')), canReview: await canReview() });
    if (q.has('fees')) {
      const which = q.get('fees');
      if (which !== 'pending' && which !== 'recent') throw new HttpError(400, 'Ask for pending or recent fees.');
      return json(res, 200, { fees: await listFees(tenant, user, which), canReview: await canReview() });
    }
    const { policy, pay, chairs } = await stored(tenant);
    const chair = await chairOf(user);
    const { rows } = await query(
      `SELECT ${STYLIST_ROW}, (u.stripe_account_id IS NOT NULL) AS has_account
         FROM stylists s
         LEFT JOIN staff_users u ON u.id = s.staff_user_id
        WHERE s.tenant_id = $1::uuid AND s.active AND s.removed_at IS NULL
          AND ($2::uuid[] IS NULL OR s.id = ANY($2::uuid[]))
        ORDER BY s.name`,
      [tenant.id, seesAll(user) ? null : chair.ids],
    );
    // Accruing here is idempotent and keeps the figure current without a cron
    // (Hobby crons run once a day); a GET writing accrual rows is accepted.
    const paySettings = paySettingsFrom(pay);
    const when = new Date();
    const dues = {};
    for (const r of rows) {
      if (r.pay_type === 'booth_renter') await accrueRent({ query }, r, when, { timeZone: tenant.timezone || 'UTC' });
      dues[r.id] = await ledgerDue({ query }, r.id, when, {
        carryForward: paySettings.rentCarryForward, timeZone: tenant.timezone || 'UTC',
      });
    }
    return json(res, 200, {
      policy: policy || EMPTY_POLICY,
      policyActive: policyFrom(policy) !== null,
      // Each chair's own fee and login: the desk's line and its policyFee.
      chairs,
      canEdit: canManageTeam(user),
      canReview: await canReview(),
      chargesReady: cardFeesOn(),
      paySettings,
      stylists: rows.map((r) => ({
        slug: r.slug, name: r.name, arrangement: arrangementOf(r), hasStripeAccount: Boolean(r.has_account),
        rentDueCents: dues[r.id].rentCents, platformDueCents: dues[r.id].platformCents,
      })),
    });
  },

  async PATCH(req, res) {
    assertSameOrigin(req);
    const user = await requireStaff(req);
    const body = await readJson(req);
    // A fee decision has its own rule (the stylist whose client it is,
    // fees.js lockFee; refunds the owner's and admins', settlement.js), so it
    // is answered before the owner-only settings below.
    if (body?.fee !== undefined) {
      const actions = {
        approve: (t, u, id) => approveFee(t, u, id),
        retry: (t, u, id) => approveFee(t, u, id, { retry: true }),
        waive: (t, u, id) => waiveFee(t, u, id),
        // A number of cents as sent: refundFee refuses anything but a whole one.
        // With the refunded total the console showed, so a second press of
        // the same refund is refused rather than made again.
        refund: (t, u, id) => refundFee(t, u, id, body.amountCents, body.expectedRefundedCents),
        resend: (t, u, id) => resendFee(t, u, id),
      };
      // Own keys only: "constructor" is on every object.
      if (!Object.hasOwn(actions, String(body.action))) throw new HttpError(400, 'Choose approve, waive, retry, refund or resend.');
      const decide = actions[body.action];
      const tenant = await tenantForUser(user);
      await ensureSchema();
      const out = await decide(tenant, user, String(body.fee));
      // Resend answers { fee, notSent }; every other action, the fee.
      return json(res, 200, body.action === 'resend' ? { ok: true, ...out } : { ok: true, fee: out });
    }
    if (!canManageTeam(user)) throw new HttpError(403, 'Only the salon owner or an admin can change these.');
    const tenant = await tenantForUser(user);
    // One part per save: a body carrying two would save the first and drop
    // the second without a word.
    const parts = ['policy', 'paySettings', 'stylist'].filter((k) => body?.[k] !== undefined);
    if (parts.length === 0) throw new HttpError(400, 'Nothing to save.');
    if (parts.length > 1) throw new HttpError(400, 'Save one thing at a time: the policy, the pay settings or one stylist.');
    await ensureSchema();

    if (parts[0] === 'policy') {
      const out = await transaction(async (db) => {
        const { policy: prev } = await storedForUpdate(db, tenant);
        const next = policyPatch(body.policy, prev);
        if (next.error) throw new HttpError(400, next.error);
        // Already on (charges switched off later) it may still be edited or
        // switched off; only switching it on is refused.
        if (next.policy.on && prev?.on !== true && !cardFeesOn()) {
          throw new HttpError(409, "Card charges aren't switched on yet. Turning the policy on now would stop bookings with the covered stylists.", 'CHARGES_OFF');
        }
        // Only a slug that is this salon's active stylist: an unknown one would
        // cover nobody, and the owner would think the policy applied to them.
        if (Object.hasOwn(body.policy, 'stylists') && next.policy.stylists?.length) {
          const { rows } = await db.query(
            `SELECT slug FROM stylists
              WHERE tenant_id = $1::uuid AND active AND removed_at IS NULL AND slug = ANY($2::text[])`,
            [tenant.id, next.policy.stylists],
          );
          const known = new Set(rows.map((r) => r.slug));
          const unknown = next.policy.stylists.filter((s) => !known.has(s));
          if (unknown.length) throw new HttpError(400, `Not a stylist here: ${unknown.join(', ')}.`);
        }
        await db.query('UPDATE tenants SET noshow_policy = $2::jsonb WHERE id = $1::uuid', [tenant.id, JSON.stringify(next.policy)]);
        return next.policy;
      });
      return json(res, 200, { ok: true, policy: out, policyActive: policyFrom(out) !== null });
    }

    if (parts[0] === 'paySettings') {
      const asked = paySettingsPatch(body.paySettings);
      if (asked.error) throw new HttpError(400, asked.error);
      const merged = await transaction(async (db) => {
        const { pay } = await storedForUpdate(db, tenant);
        const next = paySettingsFrom({ ...paySettingsFrom(pay), ...asked.patch });
        await db.query('UPDATE tenants SET pay_settings = $2::jsonb WHERE id = $1::uuid', [tenant.id, JSON.stringify(next)]);
        return next;
      });
      return json(res, 200, { ok: true, paySettings: merged });
    }

    const slug = String(body.stylist || '');
    const a = body.arrangement === null ? null : arrangementFrom(body.arrangement);
    if (body.arrangement !== null && !a) {
      throw new HttpError(400, 'Check the pay arrangement: a percentage from 0 to 100, or rent with an amount, a period and a start date.');
    }
    const timeZone = tenant.timezone || 'UTC';
    await transaction(async (db) => {
      const { rows: [s] } = await db.query(
        `SELECT ${STYLIST_ROW} FROM stylists s WHERE s.tenant_id = $1::uuid AND s.slug = $2::text FOR UPDATE`,
        [tenant.id, slug],
      );
      if (!s) throw new HttpError(404, 'No such stylist.');
      // Periods already begun are owed at the rent in force when they began,
      // so accrue them from the stored row before it changes. Holding the row
      // also keeps a GET from accruing at the new rent mid-save.
      const now = new Date();
      if (s.pay_type === 'booth_renter') await accrueRent(db, s, now, { timeZone });
      if (!a) {
        await db.query(
          `UPDATE stylists SET pay_type = NULL, stylist_pct = NULL, rent_cents = NULL, rent_period = NULL,
                  rent_starts_on = NULL, rent_accrues_from = NULL WHERE id = $1::uuid`,
          [s.id],
        );
        return;
      }
      await db.query(
        `UPDATE stylists SET pay_type = $2::text, stylist_pct = $3::numeric, rent_cents = $4::int,
                rent_period = $5::text, rent_starts_on = $6::date, rent_accrues_from = $7::date WHERE id = $1::uuid`,
        [s.id, a.payType, a.stylistPct ?? null, a.rentCents ?? null, a.rentPeriod ?? null, a.rentStartsOn ?? null,
          accruesFromAfter(s, a, salonToday(now, timeZone))],
      );
    });
    return json(res, 200, { ok: true, arrangement: a });
  },
});
