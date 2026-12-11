/**
 * The salon's no-show policy and its stylists' pay settings (card on file).
 *
 * Nothing here has a default amount, and the salon has no fee of its own
 * (Luis via Chief, 2026-12-02): each stylist sets theirs, $0 or none
 * included, so no guest is ever asked to agree to a charge their stylist did
 * not choose. The one default is the cancel window (24 hours: what salons
 * commonly use, and harmless while the policy is off), and the grace period
 * (20 minutes, kept as a setting because salons differ on it). Money is
 * integer cents.
 */

// Stripe charges nothing smaller than 50 cents: a lower fee could be agreed
// to and then never charged.
export const MIN_FEE_CENTS = 50;

const intIn = (v, lo, hi) => {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return Number.isInteger(n) && n >= lo && n <= hi ? n : null;
};

const slugList = (v) => (Array.isArray(v) ? [...new Set(v.map((s) => String(s).trim()).filter(Boolean))] : null);

// null means every stylist, so anything that is not a clean list of slugs
// must be refused: read loosely it would widen the policy to everyone.
const badStylists = (v) => v != null
  && (!Array.isArray(v) || v.some((s) => typeof s !== 'string' || s.trim() === ''));

/**
 * The stored form, for saving and for the settings screen: values may be
 * missing (a fee not yet typed) so a half-filled policy can be kept while it
 * is off. Returns { policy } or { error }.
 */
export function storedPolicyFrom(raw, previous = null) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const on = r.on === true;
  // A salon fee saved before 2026-12-02 is dropped, never charged.
  const windowHours = r.windowHours == null ? 24 : intIn(r.windowHours, 1, 168);
  if (windowHours == null) return { error: 'The cancel window must be 1 to 168 hours.' };
  const graceMin = r.graceMin == null ? 20 : intIn(r.graceMin, 0, 240);
  if (graceMin == null) return { error: 'The grace period must be 0 to 240 minutes.' };
  if (badStylists(r.stylists)) return { error: 'The stylists must be a list of stylists, or none for everyone.' };
  const stylists = r.stylists == null ? null : slugList(r.stylists);
  // Only what a guest agreed to bumps the version: switching on or off or
  // narrowing the stylists does not change the words they accepted.
  const prev = previous && typeof previous === 'object' ? previous : null;
  // A stylist's own fee is not here: the desk sends the fee it read out
  // (policyFee) and the booking keeps the one agreed to.
  const changed = !prev || prev.windowHours !== windowHours || prev.graceMin !== graceMin;
  const version = !prev || !Number.isInteger(prev.version) || prev.version < 1 ? 1 : prev.version + (changed ? 1 : 0);
  return { policy: { on, windowHours, graceMin, stylists, version } };
}

/**
 * One stylist's own policy (Luis via Chief, 2026-12-11: "each stylist should
 * get their own no-show on/off and fee, AND the cancel window and grace
 * period"), kept on their chair (`stylists.noshow`, 074): on, the cancel
 * window, the grace period and its version. Their fee stays where it was,
 * beside their prices (`noshow_fee_cents`). A save of some of the fields
 * keeps the rest, as policyPatch does for the salon's. `version` may be
 * echoed back and is ignored. Returns { policy } or { error }.
 */
const STYLIST_KEYS = ['on', 'windowHours', 'graceMin', 'version'];
export function stylistPolicyPatch(patch, previous) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return { error: 'Send the no-show settings to change.' };
  const unknown = Object.keys(patch).filter((k) => !STYLIST_KEYS.includes(k));
  if (unknown.length) return { error: `Unknown no-show setting: ${unknown.join(', ')}.` };
  if (Object.hasOwn(patch, 'on') && typeof patch.on !== 'boolean') return { error: 'The policy must be on or off.' };
  const prev = previous && typeof previous === 'object' ? previous : null;
  const out = storedPolicyFrom({ ...(prev || EMPTY_POLICY), ...patch, stylists: null }, prev);
  if (out.error) return out;
  const { on, windowHours, graceMin, version } = out.policy;
  return { policy: { on, windowHours, graceMin, version } };
}

/** The policy as shown when none was ever saved. */
export const EMPTY_POLICY = Object.freeze({ on: false, windowHours: 24, graceMin: 20, stylists: null, version: 0 });

const POLICY_KEYS = ['on', 'windowHours', 'graceMin', 'stylists', 'version'];

/**
 * A save of some of the policy's fields. What is left out keeps its stored
 * value: cleaning the patch alone would reset every omitted field to its
 * default, so switching off would drop the fee and a fee edit would widen
 * the stylist list to everyone. `version` may be echoed back from the GET
 * and is ignored; it is always worked out here. Returns { policy } or { error }.
 */
export function policyPatch(patch, previous) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return { error: 'Send the policy fields to change.' };
  const unknown = Object.keys(patch).filter((k) => !POLICY_KEYS.includes(k));
  if (unknown.length) return { error: `Unknown policy field: ${unknown.join(', ')}.` };
  const prev = previous && typeof previous === 'object' ? previous : null;
  return storedPolicyFrom({ ...(prev || EMPTY_POLICY), ...patch }, prev);
}

/**
 * The ACTIVE policy: null unless it is on and valid. It has no fee: the fee
 * is each stylist's own (policyFor), and a salon fee stored before
 * 2026-12-02 is ignored.
 */
export function policyFrom(raw) {
  if (!raw || typeof raw !== 'object' || raw.on !== true) return null;
  const windowHours = raw.windowHours == null ? 24 : intIn(raw.windowHours, 1, 168);
  const graceMin = raw.graceMin == null ? 20 : intIn(raw.graceMin, 0, 240);
  if (windowHours == null || graceMin == null) return null;
  const stylists = raw.stylists == null ? null : slugList(raw.stylists);
  const version = Number.isInteger(raw.version) && raw.version >= 0 ? raw.version : 0;
  return { on: true, windowHours, graceMin, stylists, version };
}

/**
 * The policy a booking agreed to, as kept on it (`appointments.policy`):
 * with the fee the guest accepted, which the salon's policy no longer has.
 * Null when there is no fee to charge. Read as on, since it was in force
 * when it was agreed.
 */
export function agreedFrom(raw) {
  const p = raw && typeof raw === 'object' ? policyFrom({ ...raw, on: true }) : null;
  const feeCents = raw && typeof raw === 'object' ? intIn(raw.feeCents, MIN_FEE_CENTS, 100000) : null;
  return p && feeCents != null ? { on: true, feeCents, windowHours: p.windowHours, graceMin: p.graceMin, stylists: p.stylists, version: p.version } : null;
}

/** The policy that applies to this stylist, or null (off, or not covered). */
export function policyFor(tenant, stylistSlug) {
  // tenantForUser does not select the policy. A tenant read without it would
  // look exactly like "policy off" and book without the card the salon asked
  // for, so a caller that forgot to load it fails here instead.
  if (!tenant || typeof tenant !== 'object' || !Object.hasOwn(tenant, 'noshow_policy')) {
    throw new Error('policyFor needs the tenant loaded with noshow_policy.');
  }
  // Each chair's own fee and whether it has a login (`noshow_chairs`, loaded
  // with the policy by tenant.js and withPolicy). Required for the same
  // reason as the policy: missing, every chair would look as if it had no
  // fee and book without the card its stylist asked for.
  const chairs = tenant.noshow_chairs;
  if (!Object.hasOwn(tenant, 'noshow_chairs') || !chairs || typeof chairs !== 'object') {
    throw new Error('policyFor needs the tenant loaded with noshow_chairs.');
  }
  const chair = Object.hasOwn(chairs, stylistSlug) ? chairs[stylistSlug] : null;
  // The stylist's own policy when their chair has one (074, 2026-12-11);
  // only a chair that never had one falls back to the salon's, which the
  // copy-over switched off, so a stylist added since starts Off.
  const own = chair && chair.own && typeof chair.own === 'object' ? chair.own : null;
  const p = own ? policyFrom({ ...own, stylists: null }) : policyFrom(tenant?.noshow_policy);
  if (!p) return null;
  if (p.stylists && !p.stylists.includes(stylistSlug)) return null;
  // No fee for a stylist until they have a login (Luis via Chief,
  // 2026-12-01), and no owner workaround: such a chair is simply not
  // covered, so it books with no card and nothing is ever flagged.
  if (!chair || chair.login !== true) return null;
  // Each stylist's own fee and nobody else's (Luis via Chief, 2026-12-02):
  // none, or $0, is no fee and so no card asked for. What a guest agrees to
  // is kept on their booking, so a later change never reaches a booking
  // already made.
  const fee = intIn(chair.fee, MIN_FEE_CENTS, 100000);
  return fee == null ? null : { ...p, feeCents: fee };
}

const dollars = (cents) => (cents % 100 === 0 ? String(cents / 100) : (cents / 100).toFixed(2));

/** What the guest agrees to when they save a card; must match what is charged. */
export function consentText(policy, salonName) {
  return `To book, save a card. It is not charged now. ${salonName} charges $${dollars(policy.feeCents)} if you miss your appointment or cancel less than ${policy.windowHours} hours before it.`;
}

/**
 * What "first available" says before the stylist is known: no amount, since
 * each stylist sets their own, and the cancel window only when every covered
 * stylist has the same one (each sets their own since 2026-12-11). The
 * booked stylist's exact fee and window are on the page where the card is
 * saved (Stripe's, or the manage page) before it is saved.
 */
export function firstAvailableText(policy, salonName) {
  const hours = policy && Number.isInteger(policy.windowHours) ? policy.windowHours : null;
  const late = hours == null ? "cancel inside your stylist's cancellation window" : `cancel less than ${hours} hours before it`;
  return `To book, save a card. It is not charged now. ${salonName} charges your stylist's no-show fee if you miss your appointment or ${late}. You see the amount before you save the card.`;
}

/**
 * How many minutes after a visit's start, with nobody checked in, Appt. Book
 * and Home ask "Is this a no-show?" (Luis, 2026-12-01): the salon's grace
 * period, whether or not fees are switched on, else 20. Only a question: a
 * person marks the no-show, and the stylist decides any fee.
 */
export function noShowAfterMin(raw) {
  const g = raw && typeof raw === 'object' ? intIn(raw.graceMin, 0, 240) : null;
  return g ?? 20;
}

/** A cancellation inside the window (exactly the window is still in time). */
export function isLateCancel(startsAt, now, policy) {
  return startsAt.getTime() - now.getTime() < policy.windowHours * 3600000;
}

/** From when the team may mark a visit a no-show and charge the fee. */
export function noShowFlagOpen(startsAt, now, policy) {
  return now.getTime() >= startsAt.getTime() + policy.graceMin * 60000;
}

const oneOf = (v, allowed, fallback) => (allowed.includes(v) ? v : fallback);

const PAYERS = {
  disputeFeePayer: { allowed: ['salon', 'stylist', 'platform'], label: 'dispute fee' },
};

/**
 * The fields of a pay-settings save, checked. A value it does not know is an
 * error rather than a fallback: falling back would quietly reset a choice
 * the owner had made. Returns { patch } or { error }.
 */
export function paySettingsPatch(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'Send the pay settings to change.' };
  const patch = {};
  for (const [k, v] of Object.entries(raw)) {
    if (PAYERS[k]) {
      if (!PAYERS[k].allowed.includes(v)) return { error: `Who pays the ${PAYERS[k].label} must be one of: ${PAYERS[k].allowed.join(', ')}.` };
      patch[k] = v;
    } else if (k === 'rentCarryForward') {
      if (typeof v !== 'boolean') return { error: 'Rent carry-forward must be on or off.' };
      patch[k] = v;
    } else {
      return { error: `Unknown pay setting: ${k}.` };
    }
  }
  return { patch };
}

/**
 * Who bears each Stripe cost that is still a choice, as read back. The service
 * fee and the refund fee are not: the stylist always carries both, so there is
 * no setting to store and a stored one is ignored.
 *  a stored value it does not know reads as the default. */
export function paySettingsFrom(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    disputeFeePayer: oneOf(r.disputeFeePayer, ['salon', 'stylist', 'platform'], 'salon'),
    rentCarryForward: typeof r.rentCarryForward === 'boolean' ? r.rentCarryForward : true,
  };
}

function validDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** How a stylist is paid: a share of each visit, or rent for the chair. */
export function arrangementFrom(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.payType === 'commission') {
    const n = typeof raw.stylistPct === 'string' && raw.stylistPct.trim() !== '' ? Number(raw.stylistPct) : raw.stylistPct;
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 100) return null;
    if (Math.round(n * 100) / 100 !== n) return null;
    return { payType: 'commission', stylistPct: n };
  }
  if (raw.payType === 'booth_renter') {
    const rentCents = intIn(raw.rentCents, 0, 1000000000);
    if (rentCents == null || !['week', 'month'].includes(raw.rentPeriod) || !validDate(raw.rentStartsOn)) return null;
    return { payType: 'booth_renter', rentCents, rentPeriod: raw.rentPeriod, rentStartsOn: raw.rentStartsOn };
  }
  return null;
}
