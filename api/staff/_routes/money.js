/**
 * /api/staff/money: the salon's no-show policy, who bears the Stripe costs,
 * and how each stylist is paid (commission or booth rent).
 *
 *   GET    any staff. The owner and admins get every stylist; anyone else
 *          only their own chair. Never a Stripe call: `hasStripeAccount`
 *          is read from the database.
 *   PATCH  owner and admins only (canManageTeam): exactly one of {policy},
 *          {paySettings} or {stylist: slug, arrangement}. Hiding a control
 *          never kept anybody out of the API, so the server is the gate.
 *
 * And the no-show and late-cancel fees up for review (fees.js):
 *   GET    ?fees=pending|recent, or ?fee=<id>: within the person's scope
 *          (the owner every fee, anyone else their own chair's), with
 *          `canReview` saying whether they may act. Outside it is 404.
 *   PATCH  {fee: id, action: 'approve'|'waive'|'retry'}: the owner, admins,
 *          and a manager on their own chair; anyone else 403.
 *   PATCH  {fee: id, action: 'refund', amountCents} and {fee: id, action:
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
import { approveFee, canReviewFees, getFee, listFees, waiveFee } from '../../_lib/fees.js';
import { HttpError, handler, json, readJson } from '../../_lib/http.js';
import {
  EMPTY_POLICY, arrangementFrom, paySettingsFrom, paySettingsPatch, policyFrom, policyPatch,
} from '../../_lib/noshow-policy.js';
import { accrueRent, ledgerDue, salonToday } from '../../_lib/rent.js';
import { chairOf, seesAll } from '../../_lib/scope.js';
import { refundFee, resendFee } from '../../_lib/settlement.js';
import { tenantForUser } from '../../_lib/tenant.js';

const STYLIST_ROW = `s.id, s.tenant_id, s.slug, s.name, s.pay_type, s.stylist_pct, s.rent_cents, s.rent_period,
       to_char(s.rent_starts_on, 'YYYY-MM-DD') AS rent_starts_on,
       to_char(s.rent_accrues_from, 'YYYY-MM-DD') AS rent_accrues_from`;

async function stored(tenant) {
  const { rows: [r] } = await query(
    `SELECT to_jsonb(t) -> 'noshow_policy' AS policy, to_jsonb(t) -> 'pay_settings' AS pay
       FROM tenants t WHERE t.id = $1::uuid`,
    [tenant.id],
  );
  return { policy: r?.policy || null, pay: r?.pay || {} };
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

export default handler({
  async GET(req, res) {
    assertSameOrigin(req);
    const user = await requireStaff(req);
    const tenant = await tenantForUser(user);
    await ensureSchema();
    const q = new URL(req.url, 'http://localhost').searchParams;
    if (q.has('fee')) return json(res, 200, { fee: await getFee(tenant, user, q.get('fee')), canReview: canReviewFees(user) });
    if (q.has('fees')) {
      const which = q.get('fees');
      if (which !== 'pending' && which !== 'recent') throw new HttpError(400, 'Ask for pending or recent fees.');
      return json(res, 200, { fees: await listFees(tenant, user, which), canReview: canReviewFees(user) });
    }
    const { policy, pay } = await stored(tenant);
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
    // A fee decision has its own rule (a manager decides their own chair's),
    // so it is answered before the owner-only settings below.
    if (body?.fee !== undefined) {
      if (!canReviewFees(user)) throw new HttpError(403, 'Only the salon owner, an admin or a manager can decide a fee.');
      const actions = {
        approve: (t, u, id) => approveFee(t, u, id),
        retry: (t, u, id) => approveFee(t, u, id, { retry: true }),
        waive: (t, u, id) => waiveFee(t, u, id),
        // A number of cents as sent: refundFee refuses anything but a whole one.
        refund: (t, u, id) => refundFee(t, u, id, body.amountCents),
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
