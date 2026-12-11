/**
 * Each chair's own no-show fee and whether it has a login, as every tenant
 * load carries it (`noshow_chairs`: `{ [slug]: { fee: cents | null, login } }`),
 * so policyFor (noshow-policy.js) can answer for a stylist without a query.
 *
 * - `fee` is the stylist's own fee (Luis, 2026-12-01: each stylist sets it
 *   "just like they set a price"), copied onto their chair by roster.js;
 *   null is no fee ($0 included), so no card: there is no salon fee
 *   (Luis via Chief, 2026-12-02).
 * - `login` is stylistLoginSql's: an active login linked to the chair, or an
 *   owner or admin matched to it by first name, as Dina's is. A chair with none is not covered at all (Luis
 *   via Chief, 2026-12-01: no fee until that stylist has a login).
 *
 * - `own` is the stylist's own policy (074, 2026-12-11: on, cancel window,
 *   grace period, version), or null for a chair that never had one, which
 *   falls back to the salon's (noshow-policy.js, policyFor).
 *
 * Read through to_jsonb so a database before 069 answers with no fees.
 * Interpolated into tenant queries whose FROM is `tenants`, unaliased.
 */
import { chairLoginSql } from './google-busy.js';

/**
 * The chair's own login, for fees: the active login linked to it, or an
 * owner or admin matched to it by first name (chairLoginSql), which is how
 * Dina's bookable chair belongs to her Owner login (Owner logins get no
 * chair of their own). Anyone else who only shares a first name is not
 * that stylist (review, 2026-12-02): a front-desk "Kim" must not cover
 * Kim's chair or decide its fees. Used for coverage here and for who
 * decides a fee (fees.js).
 */
export const stylistLoginSql = (s = 's', u = 'u') => `(${u}.status = 'active' AND (${u}.id = ${s}.staff_user_id
      OR (${u}.role IN ('owner', 'admin') AND ${chairLoginSql(s, u)})))`;

/**
 * Whether the chair `s` has its stylist's login (stylistLoginSql), as a
 * boolean SQL expression. Nothing is set up for a stylist until it does, no
 * fee and no service prices (Luis via Chief, 2026-12-01 and 2026-12-02).
 */
export const chairHasLoginSql = (s = 's') => `EXISTS (SELECT 1 FROM staff_users lu
      WHERE lu.tenant_id = ${s}.tenant_id AND ${stylistLoginSql(s, 'lu')})`;

export const NOSHOW_CHAIRS_SQL = `(
  SELECT coalesce(jsonb_object_agg(s.slug, jsonb_build_object(
           'fee', (to_jsonb(s) ->> 'noshow_fee_cents')::int,
           'own', CASE WHEN jsonb_typeof(to_jsonb(s) -> 'noshow') = 'object' THEN to_jsonb(s) -> 'noshow' END,
           'login', EXISTS (SELECT 1 FROM staff_users u WHERE u.tenant_id = s.tenant_id AND ${stylistLoginSql('s', 'u')}))), '{}'::jsonb)
    FROM stylists s
   WHERE s.tenant_id = tenants.id AND s.active AND (to_jsonb(s) ->> 'removed_at') IS NULL)`;
