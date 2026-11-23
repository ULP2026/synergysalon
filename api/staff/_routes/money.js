/**
 * /api/staff/money: the salon's no-show policy, who bears the Stripe costs,
 * and how each stylist is paid (commission or booth rent).
 *
 *   GET    any staff. The owner and admins get every stylist; anyone else
 *          only their own chair. Never a Stripe call: `hasStripeAccount`
 *          is read from the database.
 *   PATCH  owner and admins only (canManageTeam): {policy}, {paySettings}
 *          or {stylist: slug, arrangement}. Hiding a control never kept
 *          anybody out of the API, so the server is the gate.
 *
 * The tenant's columns are read through to_jsonb because tenantForUser does
 * not select them (and this still reads before migration 065 has run).
 */
import { assertSameOrigin, canManageTeam, requireStaff } from '../../_lib/auth.js';
import { ensureSchema } from '../../_lib/ensure-schema.js';
import { query } from '../../_lib/db.js';
import { HttpError, handler, json, readJson } from '../../_lib/http.js';
import {
  EMPTY_POLICY, arrangementFrom, paySettingsFrom, policyFrom, storedPolicyFrom,
} from '../../_lib/noshow-policy.js';
import { accrueRent, ledgerDue } from '../../_lib/rent.js';
import { chairOf, seesAll } from '../../_lib/scope.js';
import { tenantForUser } from '../../_lib/tenant.js';

async function stored(tenant) {
  const { rows: [r] } = await query(
    `SELECT to_jsonb(t) -> 'noshow_policy' AS policy, to_jsonb(t) -> 'pay_settings' AS pay
       FROM tenants t WHERE t.id = $1::uuid`,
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

export default handler({
  async GET(req, res) {
    assertSameOrigin(req);
    const user = await requireStaff(req);
    const tenant = await tenantForUser(user);
    await ensureSchema();
    const { policy, pay } = await stored(tenant);
    const chair = await chairOf(user);
    const { rows } = await query(
      `SELECT s.id, s.tenant_id, s.slug, s.name, s.pay_type, s.stylist_pct, s.rent_cents, s.rent_period,
              to_char(s.rent_starts_on, 'YYYY-MM-DD') AS rent_starts_on,
              (u.stripe_account_id IS NOT NULL) AS has_account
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
    if (!canManageTeam(user)) throw new HttpError(403, 'Only the salon owner or an admin can change these.');
    const tenant = await tenantForUser(user);
    const body = await readJson(req);
    await ensureSchema();

    if (body.policy !== undefined) {
      const { policy: prev } = await stored(tenant);
      const out = storedPolicyFrom(body.policy, prev);
      if (out.error) throw new HttpError(400, out.error);
      await query('UPDATE tenants SET noshow_policy = $2::jsonb WHERE id = $1::uuid', [tenant.id, JSON.stringify(out.policy)]);
      return json(res, 200, { ok: true, policy: out.policy, policyActive: policyFrom(out.policy) !== null });
    }

    if (body.paySettings !== undefined) {
      const { pay } = await stored(tenant);
      const merged = paySettingsFrom({ ...paySettingsFrom(pay), ...(body.paySettings || {}) });
      await query('UPDATE tenants SET pay_settings = $2::jsonb WHERE id = $1::uuid', [tenant.id, JSON.stringify(merged)]);
      return json(res, 200, { ok: true, paySettings: merged });
    }

    if (body.stylist !== undefined) {
      const slug = String(body.stylist || '');
      const { rows: [s] } = await query(
        'SELECT id FROM stylists WHERE tenant_id = $1::uuid AND slug = $2', [tenant.id, slug],
      );
      if (!s) throw new HttpError(404, 'No such stylist.');
      if (body.arrangement === null) {
        await query(
          `UPDATE stylists SET pay_type = NULL, stylist_pct = NULL, rent_cents = NULL, rent_period = NULL,
                  rent_starts_on = NULL WHERE id = $1::uuid`,
          [s.id],
        );
        return json(res, 200, { ok: true, arrangement: null });
      }
      const a = arrangementFrom(body.arrangement);
      if (!a) throw new HttpError(400, 'Check the pay arrangement: a percentage from 0 to 100, or rent with an amount, a period and a start date.');
      await query(
        `UPDATE stylists SET pay_type = $2, stylist_pct = $3::numeric, rent_cents = $4::int,
                rent_period = $5, rent_starts_on = $6::date WHERE id = $1::uuid`,
        [s.id, a.payType, a.stylistPct ?? null, a.rentCents ?? null, a.rentPeriod ?? null, a.rentStartsOn ?? null],
      );
      return json(res, 200, { ok: true, arrangement: a });
    }

    throw new HttpError(400, 'Nothing to save.');
  },
});
