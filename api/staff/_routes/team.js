/**
 * /api/staff/team: who has access, and who is asking for it.
 *
 *   GET    the team, pending requests first
 *   POST   add someone, edit their details, approve, reject, remove for
 *          good (delete), disable, re-enable, or change a role
 *
 * Everybody on the team can read the team (name, picture, email, phone,
 * role, services, hours): the salon asked that colleagues can look each
 * other up. Changing anything is POST, and POST is the owner and the
 * agency's support login only (canManageTeam), so nobody can grant
 * themselves access or edit a colleague; their own account goes through
 * /api/staff/profile. What only the admin needs (requests to join, invite
 * state, notes, who approved whom, which Google account) is left out of a
 * non-admin's copy.
 */
import {
  assertSameOrigin, canManageTeam, DEVICE_ROLE, isAgency, isSalonDevice, needsOnboarding, notAgencySql, requireStaff, requireTeamAdmin,
  TEAM_ADMIN_ROLES,
} from '../../_lib/auth.js';
import { randomBytes, createHash } from 'node:crypto';

import { query, transaction } from '../../_lib/db.js';
import { ensureSchema } from '../../_lib/ensure-schema.js';
import { keepForChair, readArrangement } from '../../_lib/pay-arrangement.js';
import {
  hoursFor, listStandalone, readHours, syncStandalone, syncStylist,
} from '../../_lib/roster.js';
import { sendInvite } from '../../_lib/email.js';
import { textInvite } from '../../_lib/sms-notify.js';
import {
  HttpError, handler, json, readJson, requireEmail, requireString,
} from '../../_lib/http.js';
import { MIN_PASSWORD_LENGTH, hashPassword } from '../../_lib/password.js';
import { stylistPhoto } from '../../_lib/stylist-photos.js';
import { tenantForUser } from '../../_lib/tenant.js';
import { balanceAt, ticketCheckoutOn } from '../../_lib/visit-money.js';
import { googleStatus } from './calendars.js';
import { moveAppointment } from './appointment.js';
import {
  assertStylistPhone, assertUsernameFree, avatarFrom, avatarStyleFrom, phoneFrom, servicesFrom, usernameFrom,
} from './profile.js';

const ROLES = ['owner', 'admin', 'manager', 'front_desk', 'stylist', DEVICE_ROLE];

/** How long an invite is good for. Long enough for a day off, short enough
 * that a forwarded link does not sit live for a month. */
const INVITE_DAYS = 7;

/**
 * A fresh invite for somebody, returned as the raw link.
 *
 * Only the hash is kept, exactly as with a session token: a copy of this table
 * is not a set of working invites. The raw token exists for the length of this
 * request and is then only in the email and on the screen of whoever added
 * them, so they can hand it over directly if the email does not arrive.
 */
async function mintInvite(req, userId) {
  const token = randomBytes(32).toString('base64url');
  await query(
    `UPDATE staff_users
        SET invite_hash = $2,
            invite_expires_at = now() + make_interval(days => $3::int),
            invited_at = now()
      WHERE id = $1`,
    [userId, createHash('sha256').update(token).digest('hex'), INVITE_DAYS],
  );
  return `${appBase(req)}/invite?t=${token}`;
}

/** The app's own address on this host: app.synergysalon.com has no /staff in its addresses (vercel.json). */
function appBase(req) {
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(':')[0];
  const proto = host.startsWith('localhost') ? 'http' : 'https';
  return `${proto}://${host}${host.startsWith('app.') ? '' : '/staff'}`;
}

/**
 * Karen's welcome to somebody invited, by email and by text, and what came
 * of each for the confirmation window: `emailed`, `texted`, whether the
 * email was refused (`emailFailed`), and `off` when the owner has switched
 * the Team Member Invitation automation off. Never throws: the account and
 * its link exist either way, and the window then shows the link to hand on.
 */
export async function deliverInvite(tenant, { id, name, email, phone, role = null, link, invitedBy, stage = null, step = null, appUrl }, deps = {}) {
  const sendMail = deps.sendInvite || sendInvite;
  const sendSms = deps.textInvite || textInvite;
  let emailed = false;
  let emailFailed = false;
  let off = false;
  try {
    const r = await sendMail({ name, email, link, appUrl, expiresDays: INVITE_DAYS, invitedBy, stage, step, device: role === DEVICE_ROLE }, tenant);
    emailed = !r?.skipped;
    off = Boolean(r?.off);
  } catch (err) {
    emailFailed = true;
    console.error('invite email failed for', email, err);
  }
  const t = await sendSms({ tenant, phone, name, link, expiresDays: INVITE_DAYS, staffUserId: id, stage });
  return {
    // `stage`: null for the first welcome, 'invite' for a reminder with a
    // fresh link, 'finish' for a reminder to finish setting up (no link
    // that sets a password: `link` is then the app's address).
    stage, step, link, emailed, emailFailed, texted: t.texted === true, textFailed: Boolean(t.failed),
    hasPhone: String(phone || '').replace(/\D/g, '').length >= 10, off, expiresDays: INVITE_DAYS,
  };
}

/**
 * What is still to come in a chair: booked visits that have not started.
 * Past visits stay where they were, under the name of whoever did them.
 */
export async function upcomingIn(tenantId, stylistIds) {
  if (!stylistIds.length) return [];
  const { rows } = await query(
    `SELECT a.ref, a.starts_at, a.guest_name, s.slug AS stylist_slug, s.name AS stylist_name,
            COALESCE(v.name, 'Appointment') AS service_name
       FROM appointments a
       JOIN stylists s ON s.id = a.stylist_id
       LEFT JOIN services v ON v.id = a.service_id
      WHERE a.tenant_id = $1::uuid AND a.stylist_id = ANY($2::uuid[])
        AND a.status = 'booked' AND a.starts_at > now()
      ORDER BY a.starts_at`,
    [tenantId, stylistIds],
  );
  return rows.map((r) => ({
    ref: r.ref, startsAt: r.starts_at, client: r.guest_name, service: r.service_name,
    stylist: r.stylist_name, stylistSlug: r.stylist_slug,
  }));
}

/**
 * Move every visit still to come from one chair to another, each at its own
 * time (asked for 2026-11-04, after a removed stylist's clients were left in
 * a chair nobody works). Each goes through moveAppointment, the desk's own
 * move: the new stylist must offer the service and be free then, within
 * their hours, and the no-overlap rule has the last word, so nothing is
 * double-booked. One that cannot move stays where it is and is returned with
 * why, for the owner to place by hand or send to somebody else. The client
 * is told of the change only when `notify` (the move's own choice).
 */
export async function reassignChair(tenant, user, { from, to, notify = true, refs = null }, deps = {}) {
  const move = deps.move || moveAppointment;
  const { rows: chairs } = await query(
    `SELECT id, slug, name, active FROM stylists WHERE tenant_id = $1::uuid AND slug = ANY($2::text[])`,
    [tenant.id, [from, to]],
  );
  const src = chairs.find((c) => c.slug === from);
  const dst = chairs.find((c) => c.slug === to);
  if (!src) throw new HttpError(404, 'That stylist is not on this salon.');
  if (!dst || !dst.active) throw new HttpError(400, 'Choose a stylist who is on the team and takes bookings.');
  if (src.id === dst.id) throw new HttpError(400, 'Choose a different stylist to move them to.');
  let list = await upcomingIn(tenant.id, [src.id]);
  if (Array.isArray(refs)) list = list.filter((a) => refs.includes(a.ref));
  const moved = [];
  const skipped = [];
  for (const a of list) {
    try {
      await move(tenant, user, a.ref, { start: new Date(a.startsAt).toISOString(), stylist: dst.slug, notify });
      moved.push(a);
    } catch (err) {
      skipped.push({ ...a, reason: err instanceof HttpError ? err.message : 'It could not be moved.' });
      if (!(err instanceof HttpError)) console.error('reassign failed for', a.ref, err);
    }
  }
  return { from: src.name, to: dst.name, moved, skipped };
}

/**
 * Before anybody is removed (2026-11-04): what is still booked in their
 * chair goes to another stylist first (`reassignTo`, a slug), or the owner
 * says plainly to keep it there (`keepAppointments`), to move one by one on
 * Appt. Book. Otherwise the removal is refused with the list, so a client
 * is never left booked with somebody who no longer works there without the
 * owner having chosen it. A visit that cannot move stops the removal, with
 * the reasons; the ones that did move stay moved.
 */
async function guardUpcoming(tenant, user, body, stylistIds, name) {
  const { rows: slugs } = stylistIds.length
    ? await query('SELECT slug FROM stylists WHERE id = ANY($1::uuid[])', [stylistIds]) : { rows: [] };
  const upcoming = await upcomingIn(tenant.id, stylistIds);
  if (!upcoming.length || body.keepAppointments === true) return;
  if (!body.reassignTo) {
    const err = new HttpError(409, `${name} still has ${upcoming.length} upcoming appointment${upcoming.length === 1 ? '' : 's'}. `
      + 'Choose who takes them before removing them.', 'HAS_APPOINTMENTS');
    err.extra = { upcoming };
    throw err;
  }
  const skipped = [];
  for (const { slug } of slugs) {
    const out = await reassignChair(tenant, user, { from: slug, to: String(body.reassignTo), notify: body.notify !== false });
    skipped.push(...out.skipped);
  }
  if (skipped.length) {
    const err = new HttpError(409, `${skipped.length} appointment${skipped.length === 1 ? '' : 's'} could not move, so ${name} was not removed. `
      + 'The others have moved. Place these on Appt. Book, or choose another stylist.', 'REASSIGN_INCOMPLETE');
    err.extra = { upcoming: skipped };
    throw err;
  }
}

/**
 * Before that: money they have not cashed out. The login goes with them, and
 * nobody else can cash it out, so the owner settles it or says it is settled
 * (`leaveBalance`). Asked first, before any appointment is moved.
 */
async function guardBalance(tenant, body, staffId, chairIds, name) {
  if (body.leaveBalance === true) return;
  const b = await balanceAt(tenant.id, staffId, chairIds);
  // What clients paid ahead too: theirs on the day of each visit.
  const cents = b.availableCents + b.pendingCents + b.aheadCents;
  if (!cents && !b.settling) return;
  const left = [cents ? `$${(cents / 100).toFixed(2)} they have not been paid` : '',
    b.settling ? `${b.settling} card payment${b.settling === 1 ? '' : 's'} still going through` : ''].filter(Boolean).join(' and ');
  const err = new HttpError(409, `${name} still has ${left}. Once they are removed it cannot be paid from the app.`, 'HAS_BALANCE');
  err.extra = { balanceCents: cents, settling: b.settling };
  throw err;
}

/**
 * Whether this person is taking bookings. Promoted to Owner or Admin without
 * a word on "Also works as a stylist" (the Team window's Save sends the role
 * alone, and shows the switch only to owners and admins), somebody who was
 * goes on taking them: off, their chair would close, or be refused while a
 * visit is still to come (Sydaria, 2026-12-15). Same rule as 074's backfill:
 * on only for an active chair.
 */
async function hasOpenChair(tenantId, userId) {
  const { rows } = await query(
    'SELECT 1 FROM stylists WHERE tenant_id = $1 AND staff_user_id = $2 AND active LIMIT 1', [tenantId, userId]);
  return rows.length > 0;
}

export default handler({
  async GET(req, res) {
    // The Team list and removals read stylists.removed_at (022); the live
    // database gets its columns here rather than from db:migrate.
    await ensureSchema();
    const user = await requireStaff(req);
    const admin = canManageTeam(user);
    // The Team is Salon Settings: the owner's only (2026-11-03). Everyone
    // else keeps their own account in My Settings (/api/staff/profile).
    const tenant = await tenantForUser(user);
    // Anyone else sees the roster (asked for 2026-11-04): who is on the team,
    // their picture and their role. Nothing they have connected, no phone,
    // email, services, hours or invite state; read-only in the console.
    if (!admin) {
      const { rows: people } = await query(
        `SELECT u.id, u.name, u.role, u.avatar, to_jsonb(s) ->> 'photo' AS photo, s.slug AS stylist_slug
           FROM staff_users u
           LEFT JOIN stylists s ON s.staff_user_id = u.id
          WHERE u.tenant_id = $1 AND u.status = 'active' AND u.active
            AND (${notAgencySql('u')} OR u.id = $2::uuid)
          ORDER BY u.name`,
        [tenant.id, user.id],
      );
      const solo = (await listStandalone({ query }, tenant.id)).filter((st) => st.bookable);
      return json(res, 200, {
        you: { id: user.id, role: user.role, canManageTeam: false },
        roster: true,
        pending: 0,
        standalone: [],
        members: [
          ...people.map((r) => ({
            id: r.id, name: r.name, role: r.role, avatar: r.avatar,
            photo: r.photo || (r.stylist_slug ? stylistPhoto(tenant.slug, r.stylist_slug) : null),
            status: 'active', you: r.id === user.id,
          })),
          ...solo.map((st) => ({
            id: st.id, name: st.name, role: 'stylist', avatar: null,
            photo: stylistPhoto(tenant.slug, st.stylistSlug), status: 'active', noLogin: true,
          })),
        ],
      });
    }

    const { rows } = await query(
      // username and pricing through to_jsonb, so the team still lists on a
      // database that has not had migration 011 yet.
      `SELECT u.id, u.name, u.email, u.phone, u.role, u.status, u.note, u.avatar,
              u.requested_at, u.approved_at, u.last_seen_at, u.created_at,
              (to_jsonb(u) ->> 'invite_hash') IS NOT NULL AS invited,
              -- An unused link that has run out (2026-11-04): the Team list
              -- says so rather than "Invited", and Resend sends a fresh one.
              (to_jsonb(u) ->> 'invite_hash') IS NOT NULL
                AND (to_jsonb(u) ->> 'invite_expires_at')::timestamptz < now() AS invite_expired,
              to_jsonb(u) ->> 'invite_expires_at' AS invite_expires_at,
              to_jsonb(u) ->> 'onboarding_step' AS onboarding_step,
              -- Still to finish setting up their account (042).
              (to_jsonb(u) ? 'onboarded_at') AND (to_jsonb(u) ->> 'onboarded_at') IS NULL AS onboarding,
              to_jsonb(u) ->> 'username' AS username,
              to_jsonb(u) ->> 'pricing' AS pricing,
              to_jsonb(u) -> 'services' AS services,
              to_jsonb(u) -> 'avatar_style' AS avatar_style,
              to_jsonb(s) ->> 'photo' AS photo,
              -- Through to_jsonb, so the team still lists before migration 010.
              to_jsonb(u) ->> 'google_email' AS google_email,
              (to_jsonb(u) ->> 'google_refresh_token') IS NOT NULL AS google_connected,
              to_jsonb(u) ->> 'google_connected_at' AS google_connected_at,
              to_jsonb(u) ->> 'google_ics' AS google_ics,
              to_jsonb(u) ->> 'google_problem' AS google_problem,
              -- 050: whether they have a Stripe account for payroll (never its id).
              (to_jsonb(u) ->> 'stripe_account_id') IS NOT NULL AS stripe_connected,
              (to_jsonb(u) ->> 'also_stylist')::boolean AS also_stylist,
              -- 075: "Uses the time clock".
              coalesce((to_jsonb(u) ->> 'time_clock')::boolean, false) AS time_clock,
              a.name AS approved_by_name,
              s.name AS stylist_name, s.slug AS stylist_slug, s.title AS stylist_title,
              -- Bookable is not a column anyone sets: it is whether this person
              -- has a live stylist row, which switching a service on creates.
              COALESCE(s.active, false) AS bookable,
              COALESCE((SELECT jsonb_agg(jsonb_build_object(
                                 'weekday', h.weekday,
                                 'starts', to_char(h.starts_at, 'HH24:MI'),
                                 'ends', to_char(h.ends_at, 'HH24:MI'))
                               ORDER BY h.weekday, h.starts_at)
                          FROM stylist_hours h WHERE h.stylist_id = s.id), '[]'::jsonb) AS hours
         FROM staff_users u
         LEFT JOIN staff_users a ON a.id = u.approved_by
         LEFT JOIN stylists s ON s.staff_user_id = u.id
        WHERE u.tenant_id = $1
          -- The agency's logins are not on the team (isAgency); each sees itself.
          AND (${notAgencySql('u')} OR u.id = $2::uuid)
        ORDER BY (u.status = 'pending') DESC, u.requested_at, u.name`,
      [tenant.id, user.id],
    );

    // Stylists who take appointments but never sign in. They are on the same
    // list because from a salon's point of view they are the same thing: a
    // person in a chair that a guest can book.
    // With the salon's portrait, as everywhere else a stylist's face appears.
    // Only the owner sees the team (asked for 2026-11-03): everybody else
    // sees their own account and nobody else's, here as on Appt. Book.
    const standalone = admin ? (await listStandalone({ query }, tenant.id))
      .map((st) => ({ ...st, photo: stylistPhoto(tenant.slug, st.stylistSlug) })) : [];

    const visible = admin ? rows : rows.filter((r) => r.id === user.id);
    const members = visible.map((r) => ({
        id: r.id,
        // Added but never signed in: their invite is still outstanding.
        invited: r.invited,
        inviteExpired: Boolean(r.invite_expired),
        inviteExpiresAt: r.invite_expires_at || null,
        onboardingStep: r.onboarding_step || null,
        // Signed in but still setting up their account (onboarding).
        onboarding: needsOnboarding(r),
        // Whether a guest can book them, and when.
        bookable: r.bookable,
        hours: r.hours ?? [],
        name: r.name,
        email: r.email,
        phone: r.phone || '',
        role: r.role,
        // Whether they run the team (canManageTeam in auth.js). It no longer
        // hides their services, prices or hours: an owner can be a stylist.
        admin: canManageTeam(r),
        // Whether an owner or admin also takes bookings (074); true for
        // everyone else, who are bookable by their services alone.
        alsoStylist: !TEAM_ADMIN_ROLES.includes(r.role) || r.also_stylist !== false,
        // Whether they clock in and out (075, RJ 2026-12-11).
        timeClock: r.time_clock === true,
        status: r.status,
        note: r.note,
        avatar: r.avatar,
        username: r.username || '',
        pricing: r.pricing || '',
        services: r.services || {},
        avatarStyle: r.avatar_style || null,
        photo: r.photo || (r.stylist_slug ? stylistPhoto(tenant.slug, r.stylist_slug) : null),
        stylist: r.stylist_name,
        stylistSlug: r.stylist_slug,
        // Connect your tools: whether their Google Calendar is linked, and as
        // whom. Never the tokens.
        google: googleStatus(r),
        // Payroll: whether they have connected Stripe from Money (2026-11-05).
        payroll: Boolean(r.stripe_connected),
        title: r.stylist_title || '',
        requestedAt: r.requested_at,
        approvedAt: r.approved_at,
        approvedBy: r.approved_by_name,
        lastSeenAt: r.last_seen_at,
      }));
    if (!admin) {
      for (const m of members) {
        // Their own row keeps everything; it is theirs.
        if (m.id === user.id) continue;
        delete m.invited; delete m.note; delete m.requestedAt; delete m.approvedAt;
        delete m.approvedBy; delete m.lastSeenAt;
        m.google = { available: m.google.available, connected: m.google.connected, via: null, account: null, since: null };
      }
    }

    return json(res, 200, {
      you: { id: user.id, role: user.role, canManageTeam: admin },
      pending: admin ? rows.filter((r) => r.status === 'pending').length : 0,
      standalone,
      members,
    });
  },

  async POST(req, res) {
    assertSameOrigin(req);
    await ensureSchema();
    const user = await requireTeamAdmin(req);
    const tenant = await tenantForUser(user);
    const body = await readJson(req);

    const action = requireString(body.action, 'Action', { max: 20 });

    // Adding somebody directly, rather than waiting for them to ask. The
    // account is active immediately, because an owner adding a person has
    // already made the decision that approval exists to capture.
    if (action === 'create') {
      const name = requireString(body.name, 'Name', { max: 120 });
      const email = requireEmail(body.email);
      const role = ROLES.includes(body.role) ? body.role : 'front_desk';
      if (TEAM_ADMIN_ROLES.includes(role) && !canManageTeam(user)) {
        throw new HttpError(403, 'Only an owner can make someone else an owner.');
      }
      assertStylistPhone(role, phoneFrom(body.phone));
      // How they are paid, chosen here (Luis, 2026-12-03): commission with a %,
      // or booth rent, weekly unless said. Left out, Money asks for it later.
      if (body.pay != null && !ticketCheckoutOn()) throw new HttpError(409, 'Taking payment in the app is not switched on.', 'CHECKOUT_OFF');
      const pay = body.pay == null ? null
        : readArrangement(body.pay?.payType === 'booth_renter' ? { rentPeriod: 'week', ...body.pay } : body.pay);
      if (pay && role !== 'stylist') throw new HttpError(400, 'Only a stylist is paid by commission or booth rent.');

      const { rows: exists } = await query(
        'SELECT id FROM staff_users WHERE tenant_id = $1 AND lower(email) = $2',
        [tenant.id, email],
      );
      if (exists[0]) throw new HttpError(409, 'Someone already has that email address.');

      const username = usernameFrom(body.username ?? null);
      await assertUsernameFree(tenant.id, username, null);
      const avatar = avatarFrom(body.avatar) ?? null;
      const pricing = String(body.pricing || '').trim().slice(0, 120);

      // No password is chosen for them. The column cannot be null, so it holds
      // a hash of something nobody has: it can never be guessed, and it can
      // never verify, so the account is unusable until the invite is accepted.
      const unusable = await hashPassword(randomBytes(32).toString('base64url'));
      const { rows } = await query(
        `INSERT INTO staff_users (tenant_id, email, password_hash, name, role,
                                  status, approved_at, approved_by, invited_by)
         VALUES ($1, $2, $3, $4, $5, 'active', now(), $6, $6)
         RETURNING id, name, email, role`,
        [tenant.id, email, unusable, name, role, user.id],
      );
      // The profile extras go in a second statement so adding a person still
      // works on a database that has not had migration 011; only the extras
      // need it.
      if (avatar) await query('UPDATE staff_users SET avatar = $2 WHERE id = $1', [rows[0].id, avatar]);
      const phone = phoneFrom(body.phone);
      // The salon's device has no phone kept: Karen answers the team's texts
      // by number, and a device's would open every book to whoever has it.
      if (phone && role !== DEVICE_ROLE) await query('UPDATE staff_users SET phone = $2 WHERE id = $1', [rows[0].id, phone]);
      const style = avatarStyleFrom(body.avatarStyle);
      if (style) await query('UPDATE staff_users SET avatar_style = $2::jsonb WHERE id = $1', [rows[0].id, style]);
      if (username || pricing) {
        await query('UPDATE staff_users SET username = $2, pricing = $3 WHERE id = $1',
          [rows[0].id, username, pricing]);
      }
      const services = servicesFrom(body.services);
      if (services) {
        await query('UPDATE staff_users SET services = $2::jsonb WHERE id = $1',
          [rows[0].id, JSON.stringify(services)]);
      }
      if (pay) await keepForChair({ query }, rows[0].id, pay, tenant.timezone || 'UTC');
      // The team is the list. Switching a service on is what makes somebody
      // bookable, so the booking side is brought into line in the same breath
      // rather than left for a separate screen nobody knows to visit.
      await transaction((client) => syncStylist(client, tenant.id, {
        id: rows[0].id, name, username,
      }, { services, hours: readHours(body.hours), title: body.title }));
      const link = await mintInvite(req, rows[0].id);
      // Sending is a courtesy, not the mechanism. No email provider, a typo in
      // the address, a spam folder -- the person adding them still has the
      // link on screen and can hand it over directly.
      // Karen's welcome (the Team Member Invitation automation, 2026-11-04):
      // an email, kept in Email History, and a text to their mobile, kept for
      // the automation's Sent History, both leading them to the setup she
      // walks them through. Switched off in Automations, neither goes and the
      // owner is handed the link instead.
      const invite = await deliverInvite(tenant, { id: rows[0].id, name, email, phone: role === DEVICE_ROLE ? null : phoneFrom(body.phone), role, link, invitedBy: user.name });
      return json(res, 201, { ok: true, member: rows[0], invite });
    }

    // Moving a chair's upcoming visits to somebody else, by slug: also for
    // a chair already removed, whose login no longer exists.
    if (action === 'reassign') {
      const out = await reassignChair(tenant, user, {
        from: requireString(body.from, 'From', { max: 80 }),
        to: requireString(body.to, 'Stylist', { max: 80 }),
        notify: body.notify !== false,
        refs: Array.isArray(body.refs) ? body.refs.map(String).slice(0, 500) : null,
      });
      return json(res, 200, { ok: true, ...out });
    }
    if (action === 'upcoming') {
      const from = requireString(body.from, 'From', { max: 80 });
      const { rows: ch } = await query('SELECT id, name FROM stylists WHERE tenant_id = $1::uuid AND slug = $2::text', [tenant.id, from]);
      if (!ch[0]) throw new HttpError(404, 'That stylist is not on this salon.');
      return json(res, 200, { ok: true, name: ch[0].name, upcoming: await upcomingIn(tenant.id, [ch[0].id]) });
    }

    const id = requireString(body.id, 'Member', { max: 64 });

    // "st_<uuid>" is a stylist with no login. They have no role, no password
    // and no session, so none of the access rules below apply to them -- only
    // what they do and when.
    if (id.startsWith('st_')) {
      if (action === 'delete') {
        await guardBalance(tenant, body, null, [id.slice(3)], 'This stylist');
        await guardUpcoming(tenant, user, body, [id.slice(3)], 'This stylist');
        // Removed for good, like anybody else: off the team and the website.
        // The row itself stays, switched off and marked removed, because
        // appointments point at it and past work keeps its name.
        const { rowCount } = await query(
          `UPDATE stylists SET active = false, removed_at = now()
            WHERE id = $1::uuid AND tenant_id = $2::uuid AND staff_user_id IS NULL`,
          [id.slice(3), tenant.id],
        );
        if (!rowCount) throw new HttpError(404, 'That stylist is not on this team.');
        return json(res, 200, { ok: true, id, action });
      }
      if (action !== 'update') throw new HttpError(400, 'That cannot be done to a stylist without a login.');
      const saved = await transaction((client) => syncStandalone(
        client, tenant.id, id.slice(3),
        { services: servicesFrom(body.services), hours: readHours(body.hours) },
      ));
      return json(res, 200, { ok: true, id, action, bookable: saved.bookable });
    }

    const { rows } = await query(
      'SELECT id, name, email, role, status, phone FROM staff_users WHERE id = $1 AND tenant_id = $2',
      [id, tenant.id],
    );
    const target = rows[0];
    if (!target) throw new HttpError(404, 'No such team member.');

    // Removing your own access, or demoting yourself, is almost always a
    // mistake and can leave a salon with no owner at all.
    if (target.id === user.id && action !== 'note') {
      throw new HttpError(400, 'You cannot change your own access.');
    }

    switch (action) {
      case 'reinvite': {
        // Resend Invitation (2026-11-04): Karen's reminder, worded for where
        // they are.
        // - Link never used (or run out): a fresh link, which ends the old
        //   one, and the "your invitation is waiting" reminder.
        // - Password chosen, setup not finished: the "finish setting up"
        //   reminder with the app's address and the step they stopped at.
        //   Never a link that sets the password again: that would be a way
        //   to take their account over.
        // - Finished: nothing to resend.
        const { rows: who } = await query(
          `SELECT id, name, email, phone, role, invite_hash,
                  (to_jsonb(u) ? 'onboarded_at') AND (to_jsonb(u) ->> 'onboarded_at') IS NULL AS setting_up,
                  to_jsonb(u) ->> 'onboarding_step' AS step
             FROM staff_users u WHERE id = $1 AND tenant_id = $2`,
          [id, tenant.id],
        );
        const m = who[0];
        if (!m) throw new HttpError(404, 'That person is not on this team.');
        if (m.invite_hash) {
          const link = await mintInvite(req, id);
          const invite = await deliverInvite(tenant, { ...m, link, invitedBy: user.name, stage: 'invite' });
          return json(res, 200, { ok: true, invite });
        }
        if (m.setting_up && !canManageTeam(m) && !isSalonDevice(m)) {
          const app = appBase(req);
          const invite = await deliverInvite(tenant, {
            ...m, link: app, appUrl: app, invitedBy: user.name, stage: 'finish', step: m.step,
          });
          return json(res, 200, { ok: true, invite });
        }
        throw new HttpError(409, `${m.name} has already finished setting up their account, so there is nothing to resend.`);
      }

      case 'approve': {
        const role = ROLES.includes(body.role) ? body.role : 'front_desk';
        if (role === DEVICE_ROLE) throw new HttpError(400, 'The salon device gets a login of its own, from Add Team Member. Choose this person’s role.');
        await query(
          `UPDATE staff_users
              SET status = 'active', active = true, role = $2,
                  approved_at = now(), approved_by = $3,
                  failed_attempts = 0, locked_until = NULL
            WHERE id = $1`,
          [target.id, role, user.id],
        );
        break;
      }

      case 'reject':
        // Deleted rather than marked, so the same person can ask again later
        // without an owner having to find and undo an old rejection.
        await query("DELETE FROM staff_users WHERE id = $1 AND status = 'pending'", [target.id]);
        break;

      // Removing somebody from the team, for good. Asked for in place of
      // turning the account off, which left people on the list.
      //
      // Their stylist row is kept but switched off first: appointments point
      // at it, so past and booked work keeps their name, and a stylist with
      // no login otherwise counts as bookable, which would leave the person
      // just removed still taking online bookings. Everything else that
      // points at the login lets go by itself: sessions and calendar tokens
      // are deleted with it, and "booked by" or "approved by" become empty.
      case 'delete': {
        if (target.role === 'owner' && !canManageTeam(user)) {
          throw new HttpError(403, 'Only an owner can remove another owner.');
        }
        {
          const { rows: theirs } = await query(
            'SELECT id FROM stylists WHERE staff_user_id = $1::uuid AND tenant_id = $2::uuid', [target.id, tenant.id],
          );
          await guardBalance(tenant, body, target.id, theirs.map((r) => r.id), target.name);
          await guardUpcoming(tenant, user, body, theirs.map((r) => r.id), target.name);
        }
        try {
          await transaction(async (client) => {
            // Marked removed as well as switched off: with the login gone the
            // row has no staff_user_id, and without the mark the Team list
            // took it for a stylist who never signs in and showed the person
            // just removed again on the next load.
            await client.query(
              `UPDATE stylists SET active = false, removed_at = now()
                WHERE staff_user_id = $1::uuid AND tenant_id = $2::uuid`,
              [target.id, tenant.id],
            );
            // Their own services (045) go off with them: nobody else does
            // them, and with no owner left they must not become the salon's.
            // Kept, not deleted, because appointments point at them.
            await client.query('SAVEPOINT own');
            try {
              await client.query(
                `UPDATE services SET active = false
                  WHERE owner_staff_id = $1::uuid AND tenant_id = $2::uuid`,
                [target.id, tenant.id],
              );
              await client.query('RELEASE SAVEPOINT own');
            } catch {
              await client.query('ROLLBACK TO SAVEPOINT own');   // before 045: nothing of theirs to switch off
            }
            await client.query(
              'DELETE FROM staff_users WHERE id = $1::uuid AND tenant_id = $2::uuid',
              [target.id, tenant.id],
            );
          });
        } catch (err) {
          // Something added outside the migrations still points at them with
          // no rule for letting go. Nothing was changed (it is one
          // transaction), so say so rather than half-removing them.
          if (err.code === '23503') {
            console.error('team delete blocked by', err.constraint, err.table);
            throw new HttpError(409, `${target.name} is still linked to other records, so they were not removed. `
              + 'Nothing was changed. Please let support know.');
          }
          throw err;
        }
        break;
      }

      case 'disable':
        await query(
          "UPDATE staff_users SET status = 'disabled', active = false WHERE id = $1",
          [target.id],
        );
        // Their sessions die now, not in two weeks when the cookie expires.
        await query('DELETE FROM staff_sessions WHERE user_id = $1', [target.id]);
        break;

      case 'enable':
        await query(
          "UPDATE staff_users SET status = 'active', active = true WHERE id = $1",
          [target.id],
        );
        break;

      case 'role': {
        const role = requireString(body.role, 'Role', { max: 20 });
        if (!ROLES.includes(role)) throw new HttpError(400, 'That is not a role.');
        // Only an owner can make another owner.
        if (TEAM_ADMIN_ROLES.includes(role) && !canManageTeam(user)) {
          throw new HttpError(403, 'Only an owner can make someone else an owner.');
        }
        assertStylistPhone(role, target.phone);
        // With the booking side in the same transaction: an owner or admin
        // is bookable only with "Also works as a stylist" on (roster.js), and
        // a refusal there (visits still to come) leaves the role as it was.
        const promoted = TEAM_ADMIN_ROLES.includes(role) && !TEAM_ADMIN_ROLES.includes(target.role);
        const keeps = promoted ? await hasOpenChair(tenant.id, target.id) : null;
        await transaction(async (client) => {
          await client.query(
            `UPDATE staff_users SET role = $2::text::staff_role, also_stylist = COALESCE($3::boolean, also_stylist),
                    phone = CASE WHEN $2::text = 'device' THEN '' ELSE phone END   -- as in update, below
              WHERE id = $1`,
            [target.id, role, keeps]);
          const { rows: after } = await client.query(
            `SELECT id, name, to_jsonb(u) ->> 'username' AS username, to_jsonb(u) -> 'services' AS services
               FROM staff_users u WHERE id = $1`, [target.id]);
          await syncStylist(client, tenant.id, after[0], { services: after[0].services });
        });
        break;
      }

      // The team modal: name, email, phone, username, pricing and picture together.
      // Each is changed only when sent, so a field nobody touched is left as
      // it was.
      case 'update': {
        if (target.role === 'owner' && !canManageTeam(user)) {
          throw new HttpError(403, 'Only an owner can change another owner.');
        }
        const sets = [];
        const params = [target.id];
        const add = (col, value) => { params.push(value); sets.push(`${col} = $${params.length}`); };
        if (body.name !== undefined) add('name', requireString(body.name, 'Name', { max: 120 }));
        if (body.email !== undefined) {
          const email = requireEmail(body.email);
          const { rows: clash } = await query(
            `SELECT 1 FROM staff_users
              WHERE tenant_id = $1 AND lower(email) = $2 AND id <> $3`,
            [tenant.id, email, target.id],
          );
          if (clash[0]) throw new HttpError(409, 'Somebody here already signs in with that email.');
          add('email', email);
        }
        // No phone on the salon's device: Karen answers the team's texts by
        // number, and this one's would open every book.
        const asDevice = (body.role ?? target.role) === DEVICE_ROLE;
        if (asDevice) { if (target.phone) add('phone', ''); } else if (body.phone !== undefined) add('phone', phoneFrom(body.phone));
        // Whatever role they end up with, a stylist leaves with a mobile number.
        assertStylistPhone(body.role ?? target.role, body.phone !== undefined ? phoneFrom(body.phone) : target.phone);
        if (body.username !== undefined) {
          const username = usernameFrom(body.username);
          await assertUsernameFree(tenant.id, username, target.id);
          add('username', username);
        }
        if (body.pricing !== undefined) add('pricing', String(body.pricing || '').trim().slice(0, 120));
        // Owners and admins included: an owner can be a stylist too, and with
        // every service off is simply not on the booking page (syncStylist).
        const services = servicesFrom(body.services);
        if (services !== undefined) add('services', JSON.stringify(services));
        const avatar = avatarFrom(body.avatar);
        if (avatar !== undefined) add('avatar', avatar);
        const style = avatarStyleFrom(body.avatarStyle);
        if (style !== undefined) add('avatar_style', style);
        if (body.role !== undefined) {
          if (!ROLES.includes(body.role)) throw new HttpError(400, 'That is not a role.');
          if (TEAM_ADMIN_ROLES.includes(body.role) && !canManageTeam(user)) {
            throw new HttpError(403, 'Only an owner can make someone else an owner.');
          }
          add('role', body.role);
        }
        // "Also works as a stylist" (074, Luis via Chief, 2026-12-11): what
        // lets an owner or admin take bookings. Set by the owner and admins.
        if (body.alsoStylist !== undefined) {
          if (typeof body.alsoStylist !== 'boolean') throw new HttpError(400, 'Also works as a stylist must be on or off.');
          if (!canManageTeam(user)) throw new HttpError(403, 'Only the salon owner or an admin can change that.');
          add('also_stylist', body.alsoStylist);
        } else if (body.role !== undefined && TEAM_ADMIN_ROLES.includes(body.role)
          && !TEAM_ADMIN_ROLES.includes(target.role)) {
          add('also_stylist', await hasOpenChair(tenant.id, target.id));
        }
        // "Uses the time clock" (075, RJ 2026-12-11): only those marked see
        // the clock. The owner and admins set it; never the agency's login,
        // which is not on the team.
        if (body.timeClock !== undefined) {
          if (typeof body.timeClock !== 'boolean') throw new HttpError(400, 'Uses the time clock must be on or off.');
          if (!canManageTeam(user)) throw new HttpError(403, 'Only the salon owner or an admin can change that.');
          if (isAgency(target)) throw new HttpError(400, 'The agency’s login does not use the time clock.');
          if (body.timeClock && (body.role ?? target.role) === DEVICE_ROLE) throw new HttpError(400, 'The salon device does not use the time clock.');
          add('time_clock', body.timeClock);
        }
        const hours = readHours(body.hours);
        if (!sets.length && !hours) throw new HttpError(400, 'Nothing to change.');
        // One transaction with the booking side: a refusal there (an owner or
        // admin switched off with visits still to come) leaves every field
        // as it was, rather than a new role with the old chair still open.
        await transaction(async (client) => {
          if (sets.length) {
            await client.query(`UPDATE staff_users SET ${sets.join(', ')} WHERE id = $1`, params);
          }
          // Read back rather than reasoning about what changed: the booking side
          // should follow the row that now exists, not the patch that was sent.
          const { rows: after } = await client.query(
            `SELECT id, name, to_jsonb(u) ->> 'username' AS username,
                    to_jsonb(u) -> 'services' AS services
               FROM staff_users u WHERE id = $1`,
            [target.id],
          );
          await syncStylist(client, tenant.id, after[0], {
            services: after[0].services, hours, title: body.title,
          });
        });
        break;
      }

      default:
        throw new HttpError(400, `"${action}" is not something you can do here.`);
    }

    return json(res, 200, { ok: true, id: target.id, action });
  },
});
