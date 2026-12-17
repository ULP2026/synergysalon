/**
 * /api/staff/money: the salon's no-show policy, who bears the Stripe costs,
 * and how each stylist is paid (commission or booth rent).
 *
 *   GET    any staff. The owner and admins get every stylist; anyone else
 *          only their own chair. Never a Stripe call: `hasStripeAccount`
 *          is read from the database. `canEdit` and `canReview` say what
 *          this person may change, and `chargesReady` whether card charges
 *          are switched on at all, so the console follows the server's own
 *          rules instead of guessing them from a role.
 *   GET    ?card=<client id>: the desk's look at that client's card on file
 *          (New appointment's client step, a held ticket): brand and last 4
 *          only, and only when it can be reused (reusableCard): a card
 *          with nowhere to send a code is never offered, and `reason` says
 *          why. A client outside the person's book is 404.
 *   PATCH  owner and admins only (canManageTeam): exactly one of {policy},
 *          {paySettings}, {stylist: slug, arrangement}, or {staff: id,
 *          arrangement} for a stylist added with their pay chosen who has no
 *          chair yet (`pendingPay` in GET, owner and admins), or
 *          {noShowFee: {stylist: slug, fee}}: that stylist's own no-show fee
 *          from the policy card (2026-12-09), the same one they type beside
 *          their prices. Hiding a control
 *          never kept anybody out of the API, so the server is the gate.
 *          Switching the policy ON is refused (409) while card charges are
 *          off: createBooking skips every covered stylist without Stripe,
 *          so it would stop all their bookings, online and at the desk.
 *
 * And the no-show and late-cancel fees up for review (fees.js):
 *   GET    ?fees=pending|recent, or ?fee=<id>: within the person's scope
 *          (the owner every fee, anyone else their own chair's), with
 *          `canReview` saying whether they may act. Outside it is 404.
 *   PATCH  {fee: id, action: 'approve'|'waive'|'retry'}: the owner, admins,
 *          and a manager on their own chair; anyone else 403.
 *   PATCH  {fee: id, action: 'refund', amountCents, expectedRefundedCents,
 *          reason}: asks for a refund, anyone who sees the fee. Nothing
 *          moves until it is approved (refund-requests.js).
 *   PATCH  {fee: id, action: 'resend'} (a paid fee's refused or unplaced
 *          shares sent again, with `notSent` saying what was not and why):
 *          the owner and admins only (settlement.js); a manager is 403.
 *   PATCH  {refund: id, action: 'approve'|'decline'}: a refund waiting for
 *          review, a ticket's or a fee's: the owner and admins only. GET
 *          ?fees= lists them beside the fees, as `refunds`.
 *
 * Every PATCH reads what it changes under SELECT ... FOR UPDATE in one
 * transaction: two owners saving at once must not each merge onto the same
 * old copy and lose the other's change.
 *
 * The tenant's columns are read through to_jsonb because tenantForUser does
 * not select them (and this still reads before migration 065 has run).
 */
import { assertSameOrigin, canManageTeam, notOnDevice, requireStaff } from '../../_lib/auth.js';
import { ensureSchema } from '../../_lib/ensure-schema.js';
import { query, transaction } from '../../_lib/db.js';
import { cardDestination } from '../../_lib/card-codes.js';
import { savedCardFor } from '../../_lib/card-hold.js';
import { UUID, approveFee, decidingChairIds, getFee, listFees, waiveFee } from '../../_lib/fees.js';
import { HttpError, handler, json, readJson } from '../../_lib/http.js';
import { NOSHOW_CHAIRS_SQL, stylistLoginSql } from '../../_lib/noshow-chairs.js';
import { readNoShowFee } from '../../_lib/noshow-fee.js';
import {
  EMPTY_POLICY, arrangementFrom, paySettingsFrom, paySettingsPatch, policyFrom, policyPatch, stylistPolicyPatch,
} from '../../_lib/noshow-policy.js';
import { STYLISTS_SET_OWN_NOSHOW } from '../../_lib/config.js';
import { STYLIST_ROW, keepForChair, readArrangement, saveArrangement } from '../../_lib/pay-arrangement.js';
import { accrueRent, ledgerDue } from '../../_lib/rent.js';
import { assertClientInChair, chairOf, seesAll, seesAllBooks } from '../../_lib/scope.js';
import { resendFee } from '../../_lib/settlement.js';
import { cardFeesOn } from '../../_lib/stripe.js';
import { askFeeRefund, decideRefund, listRefunds } from '../../_lib/refund-requests.js';
import { tenantForUser } from '../../_lib/tenant.js';

async function stored(tenant) {
  // With each chair's own fee and whether it has a login (noshow-chairs.js),
  // so the desk reads out what policyFor will store.
  const { rows: [r] } = await query(
    `SELECT to_jsonb(tenants) -> 'noshow_policy' AS policy, to_jsonb(tenants) -> 'pay_settings' AS pay,
            ${NOSHOW_CHAIRS_SQL} AS chairs
       FROM tenants WHERE tenants.id = $1::uuid`,
    [tenant.id],
  );
  return { policy: r?.policy || null, pay: r?.pay || {}, chairs: r?.chairs || {} };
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

/** Pay chosen while adding a stylist, waiting for their chair (pay-arrangement.js). */
async function pendingPay(tenant) {
  const { rows } = await query(
    `SELECT u.id, u.name, to_jsonb(u) -> 'pay_arrangement' AS kept FROM staff_users u
      WHERE u.tenant_id = $1::uuid AND u.status = 'active' AND jsonb_typeof(to_jsonb(u) -> 'pay_arrangement') = 'object'
      ORDER BY u.name`, [tenant.id]);
  return rows.map((r) => ({ staffId: r.id, name: r.name, arrangement: arrangementFrom(r.kept) })).filter((r) => r.arrangement);
}

/**
 * The client's card as the desk may see it. Staff read the last 4 back with
 * the client, so they need them; nothing else about the card (never Stripe's
 * id, never where a code would go) leaves the server. The same rule as
 * reusableCard, split so the desk can say why a card cannot be used:
 * 'none' (no card), 'expired', or 'no_destination' (saved before the app
 * kept where to reach the client, so nobody can prove it is them).
 */
async function deskCard(tenant, user, contactId) {
  const notFound = () => new HttpError(404, 'No such client.');
  if (!UUID.test(String(contactId || ''))) throw notFound();
  const { rows } = await query(
    "SELECT (to_jsonb(c) ->> 'card_pm_id') IS NOT NULL AS had FROM contacts c WHERE c.id = $1::uuid AND c.tenant_id = $2::uuid",
    [contactId, tenant.id]);
  if (!rows[0]) throw notFound();
  await assertClientInChair(user, contactId, await chairOf(user));
  const card = await savedCardFor({ query }, contactId);
  if (!card) return { card: null, reason: rows[0].had ? 'expired' : 'none' };
  if (!await cardDestination({ query }, tenant.id, contactId)) return { card: null, reason: 'no_destination' };
  return { card: { brand: card.brand || null, last4: card.last4 || null }, reason: null };
}

/**
 * One stylist's own no-show settings (Luis via Chief, 2026-12-11): on/off,
 * the cancel window and the grace period, on their chair (`stylists.noshow`).
 * Their fee is saved where it always was, beside their prices. The owner and
 * admins change anyone's; a stylist only their own, and only once
 * STYLISTS_SET_OWN_NOSHOW is on. Switching on needs card charges on
 * (CHARGES_OFF, as the salon's policy did) and a login (NO_LOGIN: nobody is
 * covered without one). Bookings already made keep the policy they agreed to.
 */
async function saveStylistNoShow(tenant, user, raw) {
  const slug = String(raw?.stylist || '');
  const patch = raw && typeof raw === 'object' ? Object.fromEntries(Object.entries(raw).filter(([k]) => k !== 'stylist')) : null;
  return transaction(async (db) => {
    const { rows: [s] } = await db.query(
      `SELECT s.id, s.name, s.staff_user_id, to_jsonb(s) -> 'noshow' AS own,
              EXISTS (SELECT 1 FROM staff_users u WHERE u.tenant_id = s.tenant_id AND ${stylistLoginSql('s', 'u')}) AS login
         FROM stylists s
        WHERE s.tenant_id = $1::uuid AND s.slug = $2::text AND s.active AND s.removed_at IS NULL
        FOR UPDATE OF s`,
      [tenant.id, slug],
    );
    if (!s) throw new HttpError(404, 'No such stylist.');
    const chair = await chairOf(user, db);
    const ownChair = Boolean(chair?.ids.some((id) => String(id) === String(s.id)));
    if (!canManageTeam(user) && !(STYLISTS_SET_OWN_NOSHOW && ownChair)) {
      throw new HttpError(403, 'Only the salon owner or an admin can change no-show settings.');
    }
    const prev = s.own && typeof s.own === 'object' ? s.own : null;
    const next = stylistPolicyPatch(patch, prev);
    if (next.error) throw new HttpError(400, next.error);
    if (next.policy.on && prev?.on !== true) {
      if (!s.login) throw new HttpError(409, `${s.name} needs a login before their no-show policy can be on.`, 'NO_LOGIN');
      if (!cardFeesOn()) {
        throw new HttpError(409, `Card charges aren't switched on yet. Turning ${s.name}'s policy on now would stop their bookings.`, 'CHARGES_OFF');
      }
    }
    await db.query('UPDATE stylists SET noshow = $2::jsonb WHERE id = $1::uuid', [s.id, JSON.stringify(next.policy)]);
    return { ok: true, stylist: slug, noShow: next.policy };
  });
}

export default handler({
  async GET(req, res) {
    assertSameOrigin(req);
    const user = await requireStaff(req);
    const tenant = await tenantForUser(user);
    await ensureSchema();
    const q = new URL(req.url, 'http://localhost').searchParams;
    if (q.has('card')) return json(res, 200, await deskCard(tenant, user, q.get('card')));
    // canReview: whether this person decides any fee (a chair of their own);
    // each fee says whether it is theirs (canDecide).
    const canReview = async () => (await decidingChairIds({ query }, user)).length > 0;
    // The salon's device books with each stylist's no-show terms and decides no fee.
    if (q.has('fee') || q.has('fees')) notOnDevice(user);
    if (q.has('fee')) return json(res, 200, { fee: await getFee(tenant, user, q.get('fee')), canReview: await canReview() });
    if (q.has('fees')) {
      const which = q.get('fees');
      if (which !== 'pending' && which !== 'recent') throw new HttpError(400, 'Ask for pending or recent fees.');
      return json(res, 200, {
        fees: await listFees(tenant, user, which), canReview: await canReview(),
        refunds: await listRefunds(tenant, user, which), canApproveRefunds: seesAll(user),
      });
    }
    const { policy, pay, chairs } = await stored(tenant);
    const chair = await chairOf(user);
    const { rows } = await query(
      `SELECT ${STYLIST_ROW}, (u.stripe_account_id IS NOT NULL) AS has_account
         FROM stylists s
         LEFT JOIN staff_users u ON u.id = s.staff_user_id
        WHERE s.tenant_id = $1::uuid AND s.active AND s.removed_at IS NULL
          AND ($2::uuid[] IS NULL OR s.id = ANY($2::uuid[]))
        ORDER BY s.name`,
      // Nobody's pay on the salon's device, though it sees every book.
      [tenant.id, seesAll(user) ? null : (chair ? chair.ids : [])],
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
    // Each chair's own fee, login and policy: the desk's line, its policyFee
    // and policyVersion. Anyone but the owner gets their own chair's only
    // (Boss's note, 2026-12-10: it carried every chair's).
    const mine = new Set(rows.map((r) => r.slug));
    const shownChairs = seesAllBooks(user) ? chairs : Object.fromEntries(Object.entries(chairs).filter(([slug]) => mine.has(slug)));
    return json(res, 200, {
      policy: policy || EMPTY_POLICY,
      policyActive: policyFrom(policy) !== null,
      chairs: shownChairs,
      // Whether a stylist may change their own no-show settings (config.js).
      noShowSelfEdit: STYLISTS_SET_OWN_NOSHOW,
      canEdit: canManageTeam(user),
      canReview: await canReview(),
      chargesReady: cardFeesOn(),
      paySettings,
      stylists: rows.map((r) => ({
        slug: r.slug, name: r.name, arrangement: arrangementOf(r), hasStripeAccount: Boolean(r.has_account),
        rentDueCents: dues[r.id].rentCents, platformDueCents: dues[r.id].platformCents,
      })),
      ...(canManageTeam(user) ? { pendingPay: await pendingPay(tenant) } : {}),
    });
  },

  async PATCH(req, res) {
    assertSameOrigin(req);
    const user = await requireStaff(req);
    notOnDevice(user);
    const body = await readJson(req);
    // A refund waiting for review: the owner's and admins' to decide.
    if (body?.refund !== undefined) {
      const tenant = await tenantForUser(user);
      await ensureSchema();
      return json(res, 200, await decideRefund(tenant, user, body.refund, body.action));
    }
    // A fee decision has its own rule (the stylist whose client it is,
    // fees.js lockFee; a refund of one is only asked for here), so it is
    // answered before the owner-only settings below.
    if (body?.fee !== undefined) {
      const actions = {
        approve: (t, u, id) => approveFee(t, u, id),
        retry: (t, u, id) => approveFee(t, u, id, { retry: true }),
        waive: (t, u, id) => waiveFee(t, u, id),
        refund: (t, u, id) => askFeeRefund(t, u, id, body),
        resend: (t, u, id) => resendFee(t, u, id),
      };
      // Own keys only: "constructor" is on every object.
      if (!Object.hasOwn(actions, String(body.action))) throw new HttpError(400, 'Choose approve, waive, retry, refund or resend.');
      const decide = actions[body.action];
      const tenant = await tenantForUser(user);
      await ensureSchema();
      const out = await decide(tenant, user, String(body.fee));
      // Resend answers { fee, notSent }, a refund the request; every other action, the fee.
      return json(res, 200, ['resend', 'refund'].includes(body.action) ? { ok: true, ...out } : { ok: true, fee: out });
    }
    if (body?.noShow !== undefined) {
      const tenant = await tenantForUser(user);
      await ensureSchema();
      return json(res, 200, await saveStylistNoShow(tenant, user, body.noShow));
    }
    if (!canManageTeam(user)) throw new HttpError(403, 'Only the salon owner or an admin can change these.');
    const tenant = await tenantForUser(user);
    // One part per save: a body carrying two would save the first and drop
    // the second without a word.
    const parts = ['policy', 'paySettings', 'stylist', 'staff', 'noShowFee'].filter((k) => body?.[k] !== undefined);
    if (parts.length === 0) throw new HttpError(400, 'Nothing to save.');
    if (parts.length > 1) throw new HttpError(400, 'Save one thing at a time: the policy, the pay settings or one stylist.');
    await ensureSchema();

    if (parts[0] === 'noShowFee') {
      // The stylist's own fee (2026-12-09: the owner sets it from the policy
      // card too). Written where the stylist's own box keeps it, their
      // login's services.noShowFee, and copied onto the chair as roster.js
      // does, so the two places always show one figure. A chair with no
      // login has no fee (Luis via Chief, 2026-12-01).
      const dollars = readNoShowFee(body.noShowFee?.fee);
      const cents = dollars ? Math.round(dollars * 100) : null;
      const slug = String(body.noShowFee?.stylist || '');
      await transaction(async (db) => {
        const { rows: [s] } = await db.query(
          `SELECT s.id, s.name,
                  (SELECT u.id FROM staff_users u
                    WHERE u.tenant_id = s.tenant_id AND ${stylistLoginSql('s', 'u')}
                    ORDER BY (u.id = s.staff_user_id) DESC NULLS LAST LIMIT 1) AS login
             FROM stylists s
            WHERE s.tenant_id = $1::uuid AND s.slug = $2::text AND s.active AND s.removed_at IS NULL
            FOR UPDATE OF s`,
          [tenant.id, slug],
        );
        if (!s) throw new HttpError(404, 'No such stylist.');
        if (!s.login) throw new HttpError(409, `${s.name} needs a login before they can have a no-show fee.`, 'NO_LOGIN');
        await db.query(
          `UPDATE staff_users SET services = jsonb_set(coalesce(services, '{}'::jsonb), '{noShowFee}', $2::jsonb)
            WHERE id = $1::uuid`,
          [s.login, JSON.stringify(dollars)],
        );
        await db.query('UPDATE stylists SET noshow_fee_cents = $2::int WHERE id = $1', [s.id, cents]);
      });
      return json(res, 200, { ok: true, stylist: slug, feeCents: cents });
    }

    if (parts[0] === 'policy') {
      const out = await transaction(async (db) => {
        const { policy: prev } = await storedForUpdate(db, tenant);
        const next = policyPatch(body.policy, prev);
        if (next.error) throw new HttpError(400, next.error);
        // Already on (charges switched off later) it may still be edited or
        // switched off; only switching it on is refused.
        if (next.policy.on && prev?.on !== true && !cardFeesOn()) {
          throw new HttpError(409, "Card charges aren't switched on yet. Turning the policy on now would stop bookings with the covered stylists.", 'CHARGES_OFF');
        }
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

    const a = readArrangement(body.arrangement, { clear: true });
    const timeZone = tenant.timezone || 'UTC';
    await transaction(async (db) => {
      if (parts[0] === 'staff') {
        const who = UUID.test(String(body.staff)) ? (await db.query(
          "SELECT id, name FROM staff_users WHERE id = $1::uuid AND tenant_id = $2::uuid AND status = 'active' AND role = 'stylist' FOR UPDATE",
          [body.staff, tenant.id])).rows[0] : null;
        if (!who) throw new HttpError(404, 'No such stylist.');
        const { rows } = await db.query('SELECT 1 FROM stylists WHERE staff_user_id = $1::uuid', [who.id]);
        if (rows.length) throw new HttpError(409, `${who.name} has a chair now. Change their pay in their window under Team.`, 'HAS_CHAIR');
        await keepForChair(db, who.id, a, timeZone);
        return;
      }
      const { rows: [s] } = await db.query(
        `SELECT ${STYLIST_ROW} FROM stylists s WHERE s.tenant_id = $1::uuid AND s.slug = $2::text FOR UPDATE`,
        [tenant.id, String(body.stylist || '')],
      );
      if (!s) throw new HttpError(404, 'No such stylist.');
      await saveArrangement(db, s, a, { timeZone });
    });
    return json(res, 200, { ok: true, arrangement: a });
  },
});
