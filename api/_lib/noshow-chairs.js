/**
 * Each chair's own no-show fee and whether it has a login, as every tenant
 * load carries it (`noshow_chairs`: `{ [slug]: { fee: cents | null, login } }`),
 * so policyFor (noshow-policy.js) can answer for a stylist without a query.
 *
 * - `fee` is the stylist's own fee (Luis, 2026-12-01: each stylist sets it
 *   "just like they set a price"), copied onto their chair by roster.js;
 *   null means the salon's.
 * - `login` is chairLoginSql's: a chair linked to a login, or matched to one
 *   by first name as Dina's is. A chair with none is not covered at all (Luis
 *   via Chief, 2026-12-01: no fee until that stylist has a login).
 *
 * Read through to_jsonb so a database before 069 answers with no fees.
 * Interpolated into tenant queries whose FROM is `tenants`, unaliased.
 */
import { chairLoginSql } from './google-busy.js';

export const NOSHOW_CHAIRS_SQL = `(
  SELECT coalesce(jsonb_object_agg(s.slug, jsonb_build_object(
           'fee', (to_jsonb(s) ->> 'noshow_fee_cents')::int,
           'login', EXISTS (SELECT 1 FROM staff_users u WHERE ${chairLoginSql('s', 'u')}))), '{}'::jsonb)
    FROM stylists s
   WHERE s.tenant_id = tenants.id AND s.active AND (to_jsonb(s) ->> 'removed_at') IS NULL)`;
