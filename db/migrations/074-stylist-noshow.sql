-- Each stylist's own no-show policy (on/off, cancel window, grace period),
-- copied once from the salon's, which is then switched off; and the switch
-- that lets an owner or admin also work as a stylist (Luis via Chief,
-- 2026-12-11). The same statements as api/_lib/stylist-noshow-schema.js,
-- which ensure-schema runs; each runs only when its column is first added.
DO $$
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
END $$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_attribute
                  WHERE attrelid = 'staff_users'::regclass AND attname = 'also_stylist' AND NOT attisdropped) THEN
    ALTER TABLE staff_users ADD COLUMN also_stylist boolean NOT NULL DEFAULT false;
    UPDATE staff_users u SET also_stylist = true
     WHERE u.role IN ('owner', 'admin')
       AND EXISTS (SELECT 1 FROM stylists s WHERE s.staff_user_id = u.id AND s.active AND s.removed_at IS NULL);
  END IF;
END $$;
