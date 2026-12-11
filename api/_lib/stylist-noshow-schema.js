/**
 * Each stylist's own no-show policy, and an owner or admin who also works as
 * a stylist (migration 074, Luis via Chief, 2026-12-11).
 *
 * `stylists.noshow` holds a chair's own on/off, cancel window, grace period
 * and version ("cancel window and grace period are NOT salon-wide"). The
 * column is added and filled in one step, so the copy runs exactly once per
 * database, when the column first appears: every active chair of a salon
 * that had a policy gets that policy as it stood for them (on only where it
 * covered them), so guests see no change on the day it ships, and the
 * salon's own policy is switched off, so a chair added afterwards (no
 * `noshow` of its own) starts Off. A salon that never saved a policy copies
 * nothing: its chairs read as off either way.
 *
 * `staff_users.also_stylist` (Luis: "an Admin can also work as a stylist, as
 * an option") is what lets an owner or admin take bookings. It starts true
 * only for an owner or admin whose chair is active today (Dina), so nobody
 * bookable now stops being bookable because of this; everyone else starts
 * off. roster.js (syncStylist) reads it.
 */
export const STYLIST_NOSHOW_SCHEMA = [
  `DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_attribute
                  WHERE attrelid = 'stylists'::regclass AND attname = 'noshow' AND NOT attisdropped) THEN
    ALTER TABLE stylists ADD COLUMN noshow jsonb;
    UPDATE stylists s
       SET noshow = jsonb_build_object(
             'on', (t.noshow_policy ->> 'on') = 'true'
                   AND (jsonb_typeof(t.noshow_policy -> 'stylists') IS DISTINCT FROM 'array'
                        OR t.noshow_policy -> 'stylists' ? s.slug),
             'windowHours', COALESCE((t.noshow_policy ->> 'windowHours')::int, 24),
             'graceMin', COALESCE((t.noshow_policy ->> 'graceMin')::int, 20),
             'version', GREATEST(COALESCE((t.noshow_policy ->> 'version')::int, 1), 1))
      FROM tenants t
     WHERE t.id = s.tenant_id AND s.active AND s.removed_at IS NULL
       AND jsonb_typeof(t.noshow_policy) = 'object';
    UPDATE tenants SET noshow_policy = jsonb_set(noshow_policy, '{on}', 'false'::jsonb)
     WHERE jsonb_typeof(noshow_policy) = 'object' AND (noshow_policy ->> 'on') = 'true';
  END IF;
END $$`,
  `DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_attribute
                  WHERE attrelid = 'staff_users'::regclass AND attname = 'also_stylist' AND NOT attisdropped) THEN
    ALTER TABLE staff_users ADD COLUMN also_stylist boolean NOT NULL DEFAULT false;
    UPDATE staff_users u SET also_stylist = true
     WHERE u.role IN ('owner', 'admin')
       AND EXISTS (SELECT 1 FROM stylists s WHERE s.staff_user_id = u.id AND s.active AND s.removed_at IS NULL);
  END IF;
END $$`,
];
