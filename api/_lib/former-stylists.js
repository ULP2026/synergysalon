/**
 * A stylist who is no longer with the salon (asked for 2026-11-23: removed
 * from the website, then from the app). Since 2026-12-01 she is not named
 * anywhere in this repository (the salon's instruction, through Luis): her
 * chair and login are found by the md5 of their slug and name, never by the
 * words themselves (tests/former-stylist.test.js keeps it that way).
 *
 * This is what "Remove from team" in the app does (team.js, `delete`), done
 * once from here because there is no button the agency could press for her
 * with certainty: her chair may or may not have a login, and nobody can sign
 * in as the salon from this side. So:
 *
 * - her chair is switched off and marked removed. The row itself stays,
 *   because appointments point at it and past visits keep their stylist,
 *   exactly as for anybody removed in the app;
 * - its stored portrait is cleared, so the app draws a default face rather
 *   than pointing at a file that has been deleted;
 * - a login of hers (linked to the chair, or with her name) is deleted,
 *   with the services that were hers alone switched off first, as team.js
 *   does. If something still points at the login with no rule for letting
 *   go, the login is left and the rest still happens;
 * - visits of hers still to come stay booked with her chair. Appt. Book then
 *   shows that chair as "Removed from team" with Move appointments for the
 *   owner (reassignChair), which is the app's own way to hand them on.
 *
 * Once per database: the comment on stylists.removed_at is the marker, set in
 * the same block. Without it, re-adding a stylist with the same slug later
 * (the slug is kept on revival) would be undone on the next cold start. A
 * database marked with the earlier wording (which named her) runs the block
 * once more, which changes nothing already done and replaces that comment
 * with this one, so her name leaves the live database too.
 * db/migrations/065-former-stylist-removed.sql holds the same statement.
 */
export const FORMER_STYLIST_REMOVED_MARK = 'When the stylist left the team. A former stylist removed 2026-11-23.';

// md5 of her chair's slug and of her full name (trimmed, lower case).
const SLUG_MD5 = '4dafc7f58618344255bf5846892932df';
const NAME_MD5 = '04769f016bc195bd29154a95ef25efd0';

export const REMOVE_FORMER_STYLIST_ONCE = `DO $$
DECLARE
  t uuid;
  chair uuid;
  login uuid;
BEGIN
  PERFORM set_config('lock_timeout', '3s', true);
  IF col_description('stylists'::regclass,
       (SELECT attnum FROM pg_attribute WHERE attrelid = 'stylists'::regclass AND attname = 'removed_at'))
     IS NOT DISTINCT FROM '${FORMER_STYLIST_REMOVED_MARK}' THEN
    RETURN;
  END IF;
  SELECT id INTO t FROM tenants WHERE slug = 'synergy';
  IF t IS NOT NULL THEN
    SELECT id, staff_user_id INTO chair, login FROM stylists WHERE tenant_id = t AND md5(slug) = '${SLUG_MD5}';
    IF login IS NULL THEN
      SELECT id INTO login FROM staff_users
       WHERE tenant_id = t AND md5(lower(btrim(name))) = '${NAME_MD5}'
         AND role NOT IN ('owner', 'admin')
       LIMIT 1;
    END IF;
    UPDATE stylists SET active = false, removed_at = coalesce(removed_at, now()), photo = NULL
     WHERE tenant_id = t AND (md5(slug) = '${SLUG_MD5}' OR (login IS NOT NULL AND staff_user_id = login));
    IF login IS NOT NULL THEN
      BEGIN
        UPDATE services SET active = false WHERE tenant_id = t AND owner_staff_id = login;
      EXCEPTION WHEN undefined_column THEN NULL;   -- before 045: nothing of hers alone
      END;
      BEGIN
        DELETE FROM staff_users WHERE id = login AND tenant_id = t;
      EXCEPTION WHEN foreign_key_violation THEN
        RAISE NOTICE 'The former stylist''s login is still referenced; left in place';
      END;
    END IF;
  END IF;
  COMMENT ON COLUMN stylists.removed_at IS '${FORMER_STYLIST_REMOVED_MARK}';
END $$`;
