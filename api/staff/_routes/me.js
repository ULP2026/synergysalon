/**
 * GET /api/staff/me: who is signed in, and what the console needs to render.
 *
 * Returns 401 rather than redirecting, so the page can decide whether to show
 * the login form or the diary without a round trip that loses the URL someone
 * was trying to reach.
 */
import { isAgency, needsOnboarding, notAgencySql, requireStaff } from '../../_lib/auth.js';
import { REMINDER_LEAD_HOURS } from '../../_lib/config.js';
import { query } from '../../_lib/db.js';
import { googleConfigured } from '../../_lib/google.js';
import { handler, json } from '../../_lib/http.js';
import { prettyPhone } from '../../_lib/karen-sms.js';
import { ensureSchema } from '../../_lib/ensure-schema.js';
import { inStylistView, seesAll, viewOf } from '../../_lib/scope.js';
import { stylistPhoto } from '../../_lib/stylist-photos.js';
import { tenantForUser } from '../../_lib/tenant.js';
import { ticketCheckoutOn } from '../../_lib/visit-money.js';

export default handler({
  async GET(req, res) {
    // Open during onboarding: it is how the console knows to show the setup.
    const user = await requireStaff(req, null, { onboarding: true });
    const tenant = await tenantForUser(user);
    // Every console session starts here, so this is where the profile
    // columns get made if db:migrate has not been run (see ensure-schema.js).
    await ensureSchema();

    // In Stylist view (2026-12-08) the owner gets a stylist's screens: the
    // console reads these two flags, so both answer as for a stylist, and the
    // lists below are her own chair's (seesAll). Her role is unchanged.
    const canAdmin = ['owner', 'admin', 'manager'].includes(user.role) && !inStylistView(user);
    // Other people's accounts: the owner and the support login only. Managers
    // keep everything else canAdmin gives them (billing, deleting clients).
    const canManage = seesAll(user);
    const [services, stylists, pending, own, team] = await Promise.all([
      query(
        // A stylist's own services (045) come with whose they are, so each
        // person's window lists theirs and nobody else's. The owner gets
        // everyone's; anyone else the salon's list and their own.
        `SELECT slug, name, category, duration_min, price_cents, consult_first,
                to_jsonb(v) ->> 'owner_staff_id' AS owner,
                COALESCE(to_jsonb(v) ->> 'price_unit', 'visit') AS price_unit
           FROM services v WHERE tenant_id = $1 AND active
            AND ($2::boolean OR (to_jsonb(v) ->> 'owner_staff_id') IS NULL
                 OR (to_jsonb(v) ->> 'owner_staff_id') = $3::text)
          ORDER BY sort_order`,
        [tenant.id, canManage, user.id],
      ),
      // The photo is the linked login's picture, so a stylist who changes it
      // in the team modal changes it on the day view's column too.
      query(
        // to_jsonb reads stylists.photo without naming it, so this still runs
        // on a database that has not had migration 012 yet.
        // services: what each one offers, so New appointment asks only
        // about the kinds and services the chosen stylist does.
        `SELECT s.slug, s.name, s.title,
                COALESCE(u.avatar, to_jsonb(s) ->> 'photo') AS photo,
                ARRAY(SELECT v.slug FROM stylist_services x
                        JOIN services v ON v.id = x.service_id
                       WHERE x.stylist_id = s.id AND v.active) AS services
           FROM stylists s
           LEFT JOIN staff_users u ON u.id = s.staff_user_id
          WHERE s.tenant_id = $1 AND s.active
            -- Anyone but the owner has only their own chair (scope.js), so
            -- New appointment and Appt. Book offer only them.
            AND ($2::boolean OR s.staff_user_id = $3::uuid)
          ORDER BY s.sort_order`,
        [tenant.id, canManage, user.id],
      ),
      // Drives the badge on Settings, so a request does not sit unseen.
      canManage
        ? query("SELECT count(*)::int n FROM staff_users WHERE tenant_id = $1 AND status = 'pending'", [tenant.id])
        : Promise.resolve({ rows: [{ n: 0 }] }),
      // A stylist who never uploaded a picture still has the portrait the
      // public site shows; the chip and the team list use it.
      query(
        `SELECT to_jsonb(s) ->> 'photo' AS photo, s.slug FROM stylists s
          WHERE s.staff_user_id = $1 LIMIT 1`,
        [user.id],
      ),
      // Everyone active, for the Clients filters: stylists by name, or the
      // whole team as stand-ins while nobody has the Stylist role. Names and
      // roles only, which everybody on the team already sees on the diary.
      query(
        `SELECT u.id, u.name, u.role, s.slug AS stylist_slug,
                to_jsonb(u) ->> 'username' AS username
           FROM staff_users u
           LEFT JOIN stylists s ON s.staff_user_id = u.id
          WHERE u.tenant_id = $1 AND u.status = 'active'
            AND ($2::boolean OR u.id = $3::uuid)
            -- The agency's logins are nobody's stylist filter (isAgency).
            AND (${notAgencySql('u')} OR u.id = $3::uuid)
          ORDER BY u.name`,
        [tenant.id, canManage, user.id],
      ),
    ]);

    return json(res, 200, {
      user: {
        name: user.name, email: user.email, role: user.role, canAdmin, canManageTeam: canManage,
        // The agency's backend login: an admin, not on the team, never booked.
        agency: isAgency(user),
        // Still to complete their account (2026-11-03): the console shows only
        // the setup screen, and every other endpoint refuses them (auth.js).
        onboarding: needsOnboarding(user),
        avatar: user.avatar ?? null,
        // Owner view or Stylist view, and whether this login has the switch.
        view: await viewOf(user),
        photo: own.rows[0]?.photo ?? (own.rows[0] ? stylistPhoto(tenant.slug, own.rows[0].slug) : null),
      },
      pendingApprovals: pending.rows[0].n,
      // The logo is the nav's mark, so it arrives with everything else rather
      // than waiting for Settings to be opened.
      // Karen's number goes under Call Karen at the top (2026-10-30), so it
      // arrives here too; empty until one is connected in Settings, Karen AI.
      salon: { name: tenant.name, timezone: tenant.timezone, logo: tenant.logo ?? null,
               karenPhone: prettyPhone(tenant.karen_phone),
               // Taking payment on a ticket (visit-money.js): what Add Team Member asks depends on it.
               ...(ticketCheckoutOn() ? { checkout: true } : {}) },
      services: services.rows.map((s) => ({
        slug: s.slug,
        name: s.name,
        category: s.category,
        durationMin: s.duration_min,
        price: s.price_cents == null ? null : s.price_cents / 100,
        consultFirst: s.consult_first,
        priceUnit: s.price_unit,   // 'visit' or 'hour' (070)
        ...(s.owner ? { owner: s.owner } : {}),
      })),
      // A real picture first: an uploaded photo, then the salon's portrait of
      // the stylist, and a chosen avatar only when there is neither.
      stylists: stylists.rows.map((s) => {
        const uploaded = s.photo && s.photo.startsWith('data:') ? s.photo : null;
        const portrait = stylistPhoto(tenant.slug, s.slug);
        return { ...s, photo: uploaded || portrait || s.photo };
      }),
      team: team.rows.map((t) => ({
        id: t.id, name: t.name, role: t.role, stylistSlug: t.stylist_slug,
        // The Clients filters print the username when there is one: short,
        // and what the person chose to be called in the app.
        username: t.username || '',
      })),
      // What Marketing, Automation shows as on or waiting. Whether email can
      // be sent is a fact about this deployment, not a setting anyone edits.
      features: {
        email: Boolean(process.env.RESEND_API_KEY),
        reminderHours: REMINDER_LEAD_HOURS,
        // Connect your tools offers Google only once the site has the
        // credentials to send somebody to Google with.
        google: googleConfigured(),
      },
    });
  },
});
