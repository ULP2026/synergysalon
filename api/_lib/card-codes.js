/**
 * Reusing a saved card (card on file) on the guest's manage page.
 *
 * The manage link proves only that somebody has the booking's link, and a
 * booking's contact is matched by the email or phone typed into the survey,
 * which anybody can type. So the card the client saved before is reached only
 * after one of two proofs that this is the client themselves:
 *
 *   - a six-digit code, sent to the email on the client's record (or, with no
 *     email, by text to the number they agreed to texts on), never to anything
 *     typed in this booking; or
 *   - a signed link (`c=`) the desk or Karen sent to that same record. A
 *     link sent anywhere else (the address typed for this booking) carries
 *     the scope 'new' and only lets them add a new card.
 *
 * Only a hash of each code is kept, a code lasts ten minutes, five wrong tries
 * spend it, and three may be sent per booking per hour. A code that matched
 * is marked verified on its row, and that row is the proof card-use checks:
 * the browser saying "verified" proves nothing.
 */
import { createHash, createHmac, randomInt, timingSafeEqual } from 'node:crypto';

import { DateTime } from 'luxon';

import { appointmentForEmail, holdApplies, inTransaction, isHeld, savedCardFor, withPolicy } from './card-hold.js';
import { logClientText } from './client-texts.js';
import { shopFrom } from './config.js';
import {
  manageUrl, prettyWhen, sendCardCodeEmail, sendCardLinkEmail, sendConfirmation,
} from './email.js';
import { emailProblem } from './email-check.js';
import { mirrorToGoogle } from './google-mirror.js';
import { HttpError } from './http.js';
import { consentText } from './noshow-policy.js';
import { sendText } from './twilio.js';
import { visitNameSql } from './visit.js';

export const CODE_MIN = 10;
export const SENDS_PER_HOUR = 3;
export const MAX_ATTEMPTS = 5;
// How long a matched code stands as proof for card-use: long enough to read
// the card and press Use this card, short enough that a page left open on a
// shared computer does not stay able to attach it.
export const PROOF_MIN = 10;

const NO_MATCH = "That code didn't match.";

const DOT = '•••';

/** "j•••@g•••.com": enough for the guest to know which inbox, not enough to learn the address. */
export function maskEmail(email) {
  const [local = '', domain = ''] = String(email || '').split('@');
  const dot = domain.lastIndexOf('.');
  const tld = dot > 0 ? domain.slice(dot) : '';
  return `${local.slice(0, 1)}${DOT}@${domain.slice(0, 1)}${DOT}${tld}`;
}

/** "•••-0170". */
export function maskPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return `${DOT}-${digits.slice(-4)}`;
}

const hashOf = (code, appointmentId) => createHash('sha256').update(`${code}${appointmentId}`).digest('hex');

function sameHash(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Where a code (or the salon's card link) for this client's saved card may
 * go: the email and phone kept with the card when it was saved (card_email,
 * card_phone: those entered for the booking that saved it, by confirmCard),
 * never the contact's current email or phone. Shared with the salon's card
 * links, so both go to one place. Those follow
 * whatever a later booking typed, and a booking is matched to a contact by
 * its phone or email alone, so the current ones say nothing about who is
 * asking. Email first; a text only to that phone, when the client agreed to
 * texts on it, their Text messages switch is on and the salon has a number
 * to send from. Null when there is nowhere (a card saved before these were
 * kept): the card is then not offered for reuse at all.
 */
export async function cardDestination(db, tenantId, contactId) {
  if (!tenantId || !contactId) return null;
  const { rows } = await db.query(
    `SELECT c.name,
            to_jsonb(c) ->> 'card_email' AS card_email,
            to_jsonb(c) ->> 'card_phone' AS card_phone,
            to_jsonb(c) ->> 'sms_consent_at' AS consent_at,
            to_jsonb(c) ->> 'sms_consent_phone' AS consent_phone,
            to_jsonb(c) ->> 'sms_ok' AS sms_ok,
            to_jsonb(t) ->> 'karen_phone' AS karen_phone
       FROM contacts c JOIN tenants t ON t.id = c.tenant_id
      WHERE c.id = $1::uuid AND c.tenant_id = $2::uuid`,
    [contactId, tenantId],
  );
  const c = rows[0];
  if (!c) return null;
  const email = String(c.card_email || '').trim();
  if (email.includes('@')) return { channel: 'email', to: email, name: c.name, hint: maskEmail(email) };
  const phone = String(c.card_phone || '').replace(/\D/g, '').slice(-10);
  const texting = process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN;
  if (phone.length === 10 && c.consent_at && c.consent_phone === phone && c.sms_ok !== 'false' && c.karen_phone && texting) {
    return { channel: 'sms', to: phone, from: c.karen_phone, name: c.name, hint: maskPhone(phone) };
  }
  return null;
}

/** The client's saved card, if it is still good and there is somewhere to prove it is them; else null. */
export async function reusableCard(db, tenantId, contactId) {
  const card = await savedCardFor(db, contactId);
  if (!card) return null;
  return await cardDestination(db, tenantId, contactId) ? card : null;
}

/**
 * Sends a new code for this appointment's client. Returns { channel, hint }.
 * The appointment's row is locked while the hour's sends are counted, so two
 * taps at once cannot both slip under the limit.
 */
export async function sendCardCode(db, tenant, appointment, { text = sendText } = {}) {
  const made = await inTransaction(db, async (q) => {
    const { rows } = await q.query(
      'SELECT id, contact_id FROM appointments WHERE id = $1::uuid AND tenant_id = $2::uuid FOR UPDATE',
      [appointment.id, tenant.id],
    );
    const a = rows[0];
    if (!a?.contact_id) throw new HttpError(409, 'We could not send a code for this booking. Please add a new card.');
    const { rows: [n] } = await q.query(
      `SELECT count(*)::int AS n FROM card_codes
        WHERE appointment_id = $1::uuid AND created_at > now() - interval '1 hour'`,
      [a.id],
    );
    if (n.n >= SENDS_PER_HOUR) {
      throw new HttpError(429, 'We have sent several codes already. Please try again later, or add a new card.', 'TOO_MANY_CODES');
    }
    const to = await cardDestination(q, tenant.id, a.contact_id);
    if (!to) throw new HttpError(409, 'We have no way to send you a code. Please add a new card.', 'NO_CODE_CHANNEL');
    const code = String(randomInt(0, 1000000)).padStart(6, '0');
    const { rows: [row] } = await q.query(
      `INSERT INTO card_codes (tenant_id, contact_id, appointment_id, code_hash, channel, expires_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::text, now() + make_interval(mins => $6::int))
       RETURNING id`,
      [tenant.id, a.contact_id, a.id, hashOf(code, a.id), to.channel, CODE_MIN],
    );
    return { ...to, code, rowId: row.id };
  });

  // Sent after the commit, so a slow provider does not hold the row lock. A
  // code that never went is taken back: it counted against nobody's limit and
  // could never have been entered.
  try {
    let out;
    if (made.channel === 'email') {
      out = await sendCardCodeEmail({ to: made.to, name: made.name, code: made.code, minutes: CODE_MIN }, tenant);
    } else {
      out = await text({
        to: `+1${made.to}`, from: made.from,
        body: `${tenant.name}: your code is ${made.code}. It works once, for ${CODE_MIN} minutes. Reply STOP to opt out.`,
      });
    }
    if (made.channel === 'email' && !out?.sent) throw new Error('no email provider');
  } catch (err) {
    console.error('card code not sent', made.channel, err.message);
    await db.query('DELETE FROM card_codes WHERE id = $1::uuid', [made.rowId]).catch(() => {});
    throw new HttpError(503, 'We could not send a code just now. Please add a new card, or call 813.654.2055.', 'CODE_NOT_SENT');
  }
  return { channel: made.channel, hint: made.hint };
}

/**
 * Checks a code against the latest one sent for this appointment. Returns the
 * saved card ({ brand, last4, expMonth, expYear }) only once it matches; every
 * refusal is the same 400, whether the code was wrong, spent, run out or
 * locked, so a refusal teaches nothing.
 */
export async function verifyCardCode(db, appointment, code) {
  const entered = String(code ?? '').trim();
  // The try is counted before it is compared, in one statement, so parallel
  // guesses cannot each read "four tries left".
  const { rows } = await db.query(
    `UPDATE card_codes SET attempts = attempts + 1
      WHERE id = (SELECT id FROM card_codes
                   WHERE appointment_id = $1::uuid AND contact_id = $2::uuid
                   ORDER BY created_at DESC LIMIT 1)
        AND attempts < $3::int AND verified_at IS NULL AND used_at IS NULL AND expires_at > now()
      RETURNING id, code_hash`,
    [appointment.id, appointment.contact_id, MAX_ATTEMPTS],
  );
  const row = rows[0];
  if (!row || !/^\d{6}$/.test(entered) || !sameHash(row.code_hash, hashOf(entered, appointment.id))) {
    throw new HttpError(400, NO_MATCH, 'BAD_CODE');
  }
  const { rowCount } = await db.query(
    'UPDATE card_codes SET verified_at = now() WHERE id = $1::uuid AND verified_at IS NULL',
    [row.id],
  );
  if (!rowCount) throw new HttpError(400, NO_MATCH, 'BAD_CODE');
  const card = await reusableCard(db, appointment.tenant_id, appointment.contact_id);
  if (!card) throw new HttpError(409, 'There is no card on file to use. Please add a new card.', 'NO_SAVED_CARD');
  return card;
}

/** Spends a matched code for this appointment's client; false when there is none to spend. */
async function spendProof(q, appointment) {
  const { rowCount } = await q.query(
    `UPDATE card_codes SET used_at = now()
      WHERE appointment_id = $1::uuid AND contact_id = $2::uuid
        AND verified_at IS NOT NULL AND verified_at > now() - make_interval(mins => $3::int)
        AND used_at IS NULL`,
    [appointment.id, appointment.contact_id, PROOF_MIN],
  );
  return rowCount > 0;
}

// ── Card links, sent by the desk or Karen ─────────────────────────────────

function linkSecret() {
  return process.env.SESSION_SECRET || process.env.TOKEN_KEY || '';
}

// What a link may do, signed into it. 'saved' shows the client's saved card
// without a code, so it is minted only for the place that card was saved
// under (cardDestination). 'new' lets them add a new card and nothing more:
// it goes to the address typed for this booking, which anybody could type.
const LINK_SCOPES = ['saved', 'new'];

const linkMac = (appointmentId, exp, scope) =>
  createHmac('sha256', linkSecret()).update(`card-link.${appointmentId}.${exp}.${scope}`).digest('base64url');

/**
 * A `c=` value for this appointment, good until `expiresAt`. `saved` must be
 * said every time, so a link that reaches the saved card is never a default.
 */
export function cardLinkToken(appointmentId, expiresAt, { saved } = {}) {
  if (typeof saved !== 'boolean') throw new Error('A card link must say whether it may show the saved card.');
  if (!linkSecret()) throw new Error('SESSION_SECRET or TOKEN_KEY is needed to sign a card link.');
  const exp = Math.floor(new Date(expiresAt).getTime() / 1000);
  if (!Number.isFinite(exp)) throw new Error('A card link needs an expiry.');
  const scope = saved ? 'saved' : 'new';
  return `${exp}.${scope}.${linkMac(appointmentId, exp, scope)}`;
}

/**
 * `{ saved }` when `token` is a link for this appointment that has not run
 * out, else null. The scope is part of what is signed, so changing 'new' to
 * 'saved' in the address breaks the link instead of widening it.
 */
export function readCardLink(token, appointmentId, now = Date.now()) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3 || !linkSecret() || !/^\d{1,12}$/.test(parts[0]) || !LINK_SCOPES.includes(parts[1])) return null;
  const exp = Number(parts[0]);
  if (!sameHash(parts[2], linkMac(appointmentId, exp, parts[1]))) return null;
  return exp * 1000 > now ? { saved: parts[1] === 'saved' } : null;
}

/** The manage page's card step for this held booking, with a link of the given scope that ends with the hold. */
export function cardLinkUrl(appt, { saved, origin = '' }) {
  const c = cardLinkToken(appt.id, appt.hold_until, { saved });
  return `${manageUrl({ site: origin }, appt.ref, appt.manage_token)}&card=choose&c=${encodeURIComponent(c)}`;
}

const SOURCES = ['saved_code', 'saved_link', 'saved_desk'];

/**
 * Attaches the client's saved card to this held appointment and confirms it,
 * inside the caller's transaction (`q`); nothing is sent. `source` is
 * 'saved_code' (a matched code is spent here too), 'saved_link' (the caller
 * checked the link) or 'saved_desk' (staff read the last 4 back with the
 * client; `confirmedBy` is their login). Only a card with somewhere it was
 * saved under (reusableCard) can be used, at the desk as on the page. The
 * consent is recorded afresh: the policy as it stands now is what was agreed
 * to. One guarded UPDATE, so it races safely with releaseExpiredHolds and
 * with a card being saved at Stripe for the same booking.
 */
export async function attachSavedCard(q, tenant, appointmentId, { source, confirmedBy = null, policyVersion = null, policyFee = null }) {
  if (!SOURCES.includes(source)) throw new Error(`unknown card source ${source}`);
  const desk = source === 'saved_desk';
  if (desk && !confirmedBy) throw new Error('A card used at the desk needs the login that confirmed it.');
  // At the desk the client agrees out loud to the fee and window the screen
  // showed, so that is the policy that must be stored: shown one version and
  // stored another would be an agreement nobody made. The fee is said with
  // the version because each stylist has their own (Luis, 2026-12-01): a
  // stylist's change does not move the salon's version.
  if (desk && (!Number.isInteger(policyVersion) || !Number.isInteger(policyFee))) {
    throw new HttpError(400, 'Read the no-show fee and window to the client, then confirm again.', 'POLICY_NOT_SHOWN');
  }
  const released = () => (desk
    ? new HttpError(409, 'This visit is no longer waiting for a card.', 'HOLD_RELEASED')
    : new HttpError(409, 'Your held time was released. Please book again.', 'HOLD_RELEASED'));
  const salon = await withPolicy(q, tenant);
  const { rows } = await q.query(
    `SELECT a.id, a.contact_id, a.status, a.hold_until, a.card_pm_id, s.slug AS stylist_slug
       FROM appointments a JOIN stylists s ON s.id = a.stylist_id
      WHERE a.id = $1::uuid AND a.tenant_id = $2::uuid
      FOR UPDATE OF a`,
    [appointmentId, tenant.id],
  );
  const a = rows[0];
  if (!isHeld(a)) throw released();
  if (source === 'saved_code' && !await spendProof(q, a)) {
    throw new HttpError(403, 'Please enter the code we sent you first.', 'CODE_NEEDED');
  }
  const card = await reusableCard(q, tenant.id, a.contact_id);
  const { rows: [pm] } = await q.query('SELECT card_pm_id, stripe_customer_id FROM contacts WHERE id = $1::uuid', [a.contact_id]);
  // The customer the card is saved under goes onto the appointment with it:
  // its fee is charged with that one, whatever the contact becomes. A card
  // with no customer could never be charged, so it is not offered.
  if (!card || !pm?.card_pm_id || !pm.stripe_customer_id) {
    throw desk
      ? new HttpError(409, 'This client has no card on file that can be used here. Send them a card link instead.', 'NO_SAVED_CARD')
      : new HttpError(409, 'There is no card on file to use. Please add a new card.', 'NO_SAVED_CARD');
  }
  const policy = holdApplies(salon, a.stylist_slug);
  if (desk && (!policy || policy.version !== policyVersion || policy.feeCents !== policyFee)) {
    throw new HttpError(409, 'The no-show policy changed since this was shown. Read the new fee and window to the client and confirm again.', 'POLICY_CHANGED');
  }
  const text = policy ? consentText(policy, tenant.name) : null;
  const { rowCount } = await q.query(
    `UPDATE appointments
        SET card_pm_id = $2::text, card_brand = $3::text, card_last4 = $4::text,
            card_saved_at = now(), card_source = $5::text, card_confirmed_by = $7::uuid,
            card_customer_id = $8::text,
            consent_at = now(), policy = $6::jsonb, hold_until = NULL, updated_at = now()
      WHERE id = $1::uuid AND status = 'booked' AND hold_until > now() AND card_pm_id IS NULL`,
    [a.id, pm.card_pm_id, card.brand, card.last4, source,
      policy ? JSON.stringify({ ...policy, consent: text }) : null, desk ? confirmedBy : null, pm.stripe_customer_id],
  );
  if (!rowCount) throw released();
}

/**
 * attachSavedCard in a transaction of its own, then the confirmation (once,
 * after the commit, so a refused email cannot undo a confirmed booking) and
 * the stylist's Google copy.
 */
export async function useSavedCard(db, tenant, appointmentId, { source, confirmedBy = null, policyVersion = null, policyFee = null }) {
  await inTransaction(db, (q) => attachSavedCard(q, tenant, appointmentId, { source, confirmedBy, policyVersion, policyFee }));
  const appt = await appointmentForEmail(db, appointmentId).catch(() => null);
  if (appt) {
    await sendConfirmation(appt, tenant).catch((err) => console.error('confirmation email failed for', appt.ref, err.message));
  }
  await mirrorToGoogle({ tenantId: tenant.id, appointmentId })
    .catch((err) => console.error('google mirror deferred', err.message));
}

/**
 * Where a link that only adds a new card may go: the booking's own email, as
 * entered for it, else a text to its phone when the client agreed to texts
 * on that very number (the A2P rule: only people who opted in are texted).
 * Never used for the saved scope: that is cardDestination's alone.
 */
export async function bookingAddress(db, tenantId, a) {
  const email = String(a.guest_email || '').trim().toLowerCase();
  if (email.includes('@') && !emailProblem(email)) {
    return { channel: 'email', to: email, name: a.guest_name, hint: maskEmail(email) };
  }
  const phone = String(a.guest_phone || '').replace(/\D/g, '').slice(-10);
  if (phone.length !== 10 || !a.contact_id) return null;
  if (!process.env.TWILIO_ACCOUNT_SID || !process.env.TWILIO_AUTH_TOKEN) return null;
  const { rows: [c] } = await db.query(
    `SELECT to_jsonb(c) ->> 'sms_consent_at' AS consent_at,
            to_jsonb(c) ->> 'sms_consent_phone' AS consent_phone,
            to_jsonb(c) ->> 'sms_ok' AS sms_ok,
            to_jsonb(t) ->> 'karen_phone' AS karen_phone
       FROM contacts c JOIN tenants t ON t.id = c.tenant_id
      WHERE c.id = $1::uuid AND c.tenant_id = $2::uuid`,
    [a.contact_id, tenantId],
  );
  if (!c?.consent_at || c.consent_phone !== phone || c.sms_ok === 'false' || !c.karen_phone) return null;
  return { channel: 'sms', to: phone, from: c.karen_phone, name: a.guest_name, hint: maskPhone(phone) };
}

const LINK_PLACEHOLDER = '[card link]';
const shortWhen = (iso, zone) => DateTime.fromJSDate(new Date(iso)).setZone(zone).toFormat("ccc, LLL d 'at' h:mm a");

/** The text that carries a card link. */
export function cardLinkText(tenant, { service, stylist, when, url }) {
  return `${tenant.name}: your ${service} with ${stylist} on ${when} is held for you. `
    + `Tap to confirm your card: ${url} Reply STOP to opt out.`;
}

/**
 * Sends the card link for a held booking (the desk, a ticket, a team member
 * booking by text). Returns { sent, saved, channel, hint }, never the link:
 * whoever asked for it does not need it, and must not be able to pass it on.
 *
 * With a saved card that can be reused, the link that shows it goes only to
 * where that card was saved (cardDestination), whatever was typed for this
 * booking. Otherwise the link only adds a new card, and goes to the booking's
 * own email or consented phone. Call it after any transaction: a slow
 * provider then holds no lock, and a failure only leaves the hold to run out.
 */
export async function sendCardLink(db, tenant, appointmentId, { origin = shopFrom(tenant).site, text = sendText } = {}) {
  const { rows: [a] } = await db.query(
    `SELECT a.id, a.ref, a.manage_token, a.contact_id, a.status, a.hold_until, a.card_pm_id, a.starts_at,
            a.guest_name, a.guest_email, a.guest_phone, s.name AS stylist_name, ${visitNameSql()} AS service_name
       FROM appointments a
       JOIN stylists s ON s.id = a.stylist_id
       JOIN services v ON v.id = a.service_id
      WHERE a.id = $1::uuid AND a.tenant_id = $2::uuid`,
    [appointmentId, tenant.id],
  );
  if (!isHeld(a)) return { sent: false, saved: false, reason: 'not held' };
  let to = null;
  let saved = false;
  if (a.contact_id && await reusableCard(db, tenant.id, a.contact_id)) {
    to = await cardDestination(db, tenant.id, a.contact_id);
    saved = Boolean(to);
  }
  if (!to) to = await bookingAddress(db, tenant.id, a);
  if (!to) return { sent: false, saved: false, reason: 'nowhere' };

  const zone = tenant.timezone;
  const stylist = String(a.stylist_name || '').trim().split(/\s+/)[0] || 'your stylist';
  const out = { saved, channel: to.channel, hint: to.hint };
  try {
    const url = cardLinkUrl(a, { saved, origin });
    if (to.channel === 'email') {
      const sent = await sendCardLinkEmail({
        to: to.to, name: to.name || a.guest_name, url, service: a.service_name, stylist,
        when: prettyWhen(a.starts_at, zone), until: shortWhen(a.hold_until, zone),
      }, tenant);
      if (!sent?.sent) throw new Error('no email provider');
    } else {
      const body = cardLinkText(tenant, { service: a.service_name, stylist, url, when: shortWhen(a.starts_at, zone) });
      await text({ to: `+1${to.to}`, from: to.from, body });
      // On the client's Activity, without the link: it is a working key to
      // their booking, and the Activity is read by the whole desk.
      await logClientText(db, {
        tenantId: tenant.id, contactId: a.contact_id, direction: 'out', kind: 'card_link', phone: to.to,
        body: withoutLinks(body, [url]),
      });
    }
  } catch (err) {
    console.error('card link not sent for', a.ref, to.channel, err.message);
    return { ...out, sent: false, reason: 'failed' };
  }
  // Every link that went counts towards the ticket's ten-minute wait
  // (appointment.js), the one sent at booking by the desk or Karen
  // included: without it, Send card link straight after booking messaged
  // the client twice. A failed send is not marked, so it can be tried again.
  await db.query('UPDATE appointments SET card_link_sent_at = now() WHERE id = $1::uuid', [a.id])
    .catch((err) => console.error('card link time not kept for', a.ref, err.message));
  return { ...out, sent: true };
}

/** `text` with each of `secrets` (card links) taken out, for anything kept, logged or read by a model. */
export function withoutLinks(text, secrets = []) {
  return secrets.filter(Boolean).reduce((s, x) => s.split(x).join(LINK_PLACEHOLDER), String(text ?? ''));
}
