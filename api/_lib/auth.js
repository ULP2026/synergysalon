/**
 * Staff sessions.
 *
 * A random token in an HttpOnly cookie; only its SHA-256 is stored, so a
 * leaked database backup cannot be replayed as a login. There is no JWT here
 * on purpose: a session that cannot be revoked is the wrong shape for a shared
 * salon computer where someone leaves and access has to stop that afternoon.
 */
import { createHash, randomBytes } from 'node:crypto';

import { TEAM_ADMIN_EMAILS } from './config.js';
import { query } from './db.js';
import { HttpError } from './http.js';

const COOKIE = 'synergy_staff';
const SESSION_DAYS = 14;
/** Re-issued no more often than this, to avoid a write on every request. */
const TOUCH_AFTER_MIN = 30;

function hash(token) {
  return createHash('sha256').update(token).digest('hex');
}

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export async function createSession(res, user, userAgent = '') {
  const token = randomBytes(32).toString('base64url');
  const expires = new Date(Date.now() + SESSION_DAYS * 86_400_000);

  await query(
    `INSERT INTO staff_sessions (user_id, token_hash, expires_at, user_agent)
     VALUES ($1, $2, $3, $4)`,
    [user.id, hash(token), expires, String(userAgent).slice(0, 300)],
  );

  // Lax rather than Strict: the team follows links to the diary from email
  // and chat, and Strict would drop the session on the way in. Still blocks
  // the cross-site POSTs that matter.
  const parts = [
    `${COOKIE}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${SESSION_DAYS * 86_400}`,
  ];
  if (process.env.NODE_ENV !== 'development') parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
  return token;
}

export async function destroySession(req, res) {
  const token = parseCookies(req)[COOKIE];
  if (token) await query('DELETE FROM staff_sessions WHERE token_hash = $1', [hash(token)]);
  res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

/**
 * The signed-in user, or null. Expired sessions are treated as absent and
 * cleaned up as they are encountered, which keeps the table tidy without a
 * separate job.
 */
export async function currentUser(req) {
  const token = parseCookies(req)[COOKIE];
  if (!token) return null;

  const { rows } = await query(
    `SELECT u.id, u.tenant_id, u.email, u.name, u.role, u.active, u.status, u.avatar,
            -- Through to_jsonb so sign-in still works before migration 042:
            -- without the column nobody is held at onboarding.
            (to_jsonb(u) ? 'onboarded_at') AND (to_jsonb(u) ->> 'onboarded_at') IS NULL AS onboarding,
            -- Owner view or Stylist view (073), read by seesAll in scope.js;
            -- through to_jsonb so sign-in runs before the column exists.
            to_jsonb(u) ->> 'view_mode' AS view_mode,
            s.id AS session_id, s.last_seen_at, t.slug AS tenant_slug, t.timezone
       FROM staff_sessions s
       JOIN staff_users u ON u.id = s.user_id
       JOIN tenants t ON t.id = u.tenant_id
      WHERE s.token_hash = $1 AND s.expires_at > now()`,
    [hash(token)],
  );

  const user = rows[0];
  // A pending account has been created but not approved, and a disabled one
  // has had access taken away. Neither should survive on a cookie issued
  // earlier: revoking access has to take effect the same afternoon.
  if (!user || !user.active || user.status !== 'active') return null;

  const stale = !user.last_seen_at
    || Date.now() - new Date(user.last_seen_at).getTime() > TOUCH_AFTER_MIN * 60_000;
  if (stale) {
    await query(
      `UPDATE staff_sessions SET last_seen_at = now() WHERE id = $1;
       UPDATE staff_users SET last_seen_at = now() WHERE id = $2`,
      [user.session_id, user.id],
    ).catch(() => { /* a missed timestamp is not worth failing a request over */ });
  }
  return user;
}

/**
 * Whether this person still has their account to complete before the app
 * opens (asked for 2026-11-03). Somebody added to the team starts here; the
 * owner and admins never do, since they set everybody else up.
 */
export function needsOnboarding(user) {
  return Boolean(user?.onboarding) && !canManageTeam(user);
}

/**
 * Use at the top of every staff endpoint.
 *
 * Somebody who has not finished onboarding is refused everything except the
 * few endpoints that pass `{ onboarding: true }`: who they are (me), their
 * own account (profile) and their own calendar connection (calendars). The
 * console shows them only the setup screen, but hiding the app is not what
 * keeps them out of it: this is.
 */
export async function requireStaff(req, roles = null, { onboarding = false } = {}) {
  const user = await currentUser(req);
  if (!user) throw new HttpError(401, 'Please sign in.');
  if (!onboarding && needsOnboarding(user)) {
    throw new HttpError(403, 'Finish setting up your account first.', 'ONBOARDING');
  }
  if (roles && !roles.includes(actingRole(user))) {
    throw stylistViewRefusal(user) || new HttpError(403, 'You do not have access to that.');
  }
  return user;
}

/**
 * The owner has switched to Stylist view (staff_users.view_mode, 073,
 * 2026-12-08). Here rather than in scope.js because the role checks below
 * need it and scope.js already imports this file.
 */
export function inStylistView(user) {
  return user?.view_mode === 'stylist';
}

/**
 * The role a person acts with. In Stylist view the owner acts as a stylist
 * for every role check on the server, not only on screen (Boss's first pass,
 * 2026-12-09: Team, Money, Karen and Home writes were hidden but still
 * allowed). Her stored role never changes; switching back restores it. The
 * one thing Stylist view leaves her is the switch back (profile.js).
 */
export function actingRole(user) {
  return inStylistView(user) && canManageTeam(user) ? 'stylist' : user?.role;
}

/** The refusal for an owner action asked for in Stylist view: it says how to get it back. */
export function stylistViewRefusal(user) {
  return inStylistView(user) && canManageTeam(user)
    ? new HttpError(403, 'Switch to Owner view to do that.', 'STYLIST_VIEW')
    : null;
}

/**
 * Whether this person may open, change or act for somebody else's account.
 *
 * Everybody else sees and changes their own account only. Managers used to
 * be able to as well; the salon asked for that to be the owner alone, plus
 * the agency's support login (TEAM_ADMIN_EMAILS), which sets people up, and
 * then (2026-10-16) an Admin role with the same rights, so whoever runs the
 * app need not be made an owner to do it.
 */
export const TEAM_ADMIN_ROLES = ['owner', 'admin'];

export function canManageTeam(user) {
  if (!user) return false;
  return TEAM_ADMIN_ROLES.includes(user.role)
    || TEAM_ADMIN_EMAILS.includes(String(user.email || '').trim().toLowerCase());
}

/**
 * The agency's own logins (TEAM_ADMIN_EMAILS): admins of the app who work
 * on it from behind, and are not on the salon's team (asked for
 * 2026-11-06). They see and change everything an admin does, but no team
 * list, stylist filter, Appt. Book column or Karen roster shows them to
 * anybody else, they never skip into the setup screens, and they are never
 * bookable (syncStylist).
 */
export function isAgency(user) {
  return TEAM_ADMIN_EMAILS.includes(String(user?.email || '').trim().toLowerCase());
}

/**
 * SQL for "this login is not the agency's", on a staff_users alias. The
 * addresses are the code's own constant, never input, and quoted anyway.
 */
export function notAgencySql(alias) {
  const list = TEAM_ADMIN_EMAILS.map((e) => `'${String(e).replace(/'/g, "''")}'`).join(', ');
  return list ? `lower(trim(${alias}.email)) NOT IN (${list})` : 'true';
}

/** requireStaff, and then canManageTeam, in Owner view. */
export async function requireTeamAdmin(req) {
  const user = await requireStaff(req);
  const refused = stylistViewRefusal(user);
  if (refused) throw refused;
  if (!canManageTeam(user)) {
    throw new HttpError(403, 'Only an owner or admin can open other team members’ accounts.');
  }
  return user;
}

/**
 * Cookies are sent on cross-site POSTs from forms, so a same-origin check is
 * what stops another site from booking or cancelling on a signed-in member of
 * staff's behalf.
 */
export function assertSameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return;                       // same-origin fetch, or a server-side call
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  try {
    if (new URL(origin).host !== host) throw new Error('mismatch');
  } catch {
    throw new HttpError(403, 'Request blocked.');
  }
}
