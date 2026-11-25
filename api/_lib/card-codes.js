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
 *   - a signed link (`c=`) the desk or Karen sent to that same record.
 *
 * Only a hash of each code is kept, a code lasts ten minutes, five wrong tries
 * spend it, and three may be sent per booking per hour. A code that matched
 * is marked verified on its row, and that row is the proof card-use checks:
 * the browser saying "verified" proves nothing.
 */
import { createHash, createHmac, randomInt, timingSafeEqual } from 'node:crypto';

import { appointmentForEmail, holdApplies, inTransaction, isHeld, savedCardFor } from './card-hold.js';
import { sendCardCodeEmail, sendConfirmation } from './email.js';
import { mirrorToGoogle } from './google-mirror.js';
import { HttpError } from './http.js';
import { consentText } from './noshow-policy.js';
import { sendText } from './twilio.js';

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

// ── Card links, sent by the desk or Karen to the contact on record ────────

function linkSecret() {
  return process.env.SESSION_SECRET || process.env.TOKEN_KEY || '';
}

const linkMac = (appointmentId, exp) =>
  createHmac('sha256', linkSecret()).update(`card-link.${appointmentId}.${exp}`).digest('base64url');

/** A `c=` value for this appointment, good until `expiresAt`. */
export function cardLinkToken(appointmentId, expiresAt) {
  if (!linkSecret()) throw new Error('SESSION_SECRET or TOKEN_KEY is needed to sign a card link.');
  const exp = Math.floor(new Date(expiresAt).getTime() / 1000);
  if (!Number.isFinite(exp)) throw new Error('A card link needs an expiry.');
  return `${exp}.${linkMac(appointmentId, exp)}`;
}

/** Whether `token` is a link for this appointment that has not run out. */
export function readCardLink(token, appointmentId, now = Date.now()) {
  const parts = String(token || '').split('.');
  if (parts.length !== 2 || !linkSecret() || !/^\d{1,12}$/.test(parts[0])) return false;
  const exp = Number(parts[0]);
  if (!sameHash(parts[1], linkMac(appointmentId, exp))) return false;
  return exp * 1000 > now;
}

/**
 * Attaches the client's saved card to this held appointment, confirms it, and
 * sends the confirmation. `source` is 'saved_code' (a matched code is spent
 * in the same transaction) or 'saved_link' (the caller checked the link).
 * The consent is recorded afresh: the guest agreed to the policy as it stands
 * now, beside the button they pressed. Refused with 409 once the hold is gone.
 */
export async function useSavedCard(db, tenant, appointmentId, { source }) {
  if (!['saved_code', 'saved_link'].includes(source)) throw new Error(`unknown card source ${source}`);
  await inTransaction(db, async (q) => {
    const { rows } = await q.query(
      `SELECT a.id, a.contact_id, a.status, a.hold_until, a.card_pm_id, s.slug AS stylist_slug
         FROM appointments a JOIN stylists s ON s.id = a.stylist_id
        WHERE a.id = $1::uuid AND a.tenant_id = $2::uuid
        FOR UPDATE OF a`,
      [appointmentId, tenant.id],
    );
    const a = rows[0];
    if (!isHeld(a)) throw new HttpError(409, 'Your held time was released. Please book again.', 'HOLD_RELEASED');
    if (source === 'saved_code' && !await spendProof(q, a)) {
      throw new HttpError(403, 'Please enter the code we sent you first.', 'CODE_NEEDED');
    }
    const card = await reusableCard(q, tenant.id, a.contact_id);
    const { rows: [pm] } = await q.query('SELECT card_pm_id FROM contacts WHERE id = $1::uuid', [a.contact_id]);
    if (!card || !pm?.card_pm_id) {
      throw new HttpError(409, 'There is no card on file to use. Please add a new card.', 'NO_SAVED_CARD');
    }
    const policy = holdApplies(tenant, a.stylist_slug);
    const text = policy ? consentText(policy, tenant.name) : null;
    const { rowCount } = await q.query(
      `UPDATE appointments
          SET card_pm_id = $2::text, card_brand = $3::text, card_last4 = $4::text,
              card_saved_at = now(), card_source = $5::text,
              consent_at = now(), policy = $6::jsonb, hold_until = NULL, updated_at = now()
        WHERE id = $1::uuid AND status = 'booked' AND hold_until > now() AND card_pm_id IS NULL`,
      [a.id, pm.card_pm_id, card.brand, card.last4, source, policy ? JSON.stringify({ ...policy, consent: text }) : null],
    );
    if (!rowCount) throw new HttpError(409, 'Your held time was released. Please book again.', 'HOLD_RELEASED');
  });

  // After the commit: a refused email must not undo a confirmed booking.
  const appt = await appointmentForEmail(db, appointmentId).catch(() => null);
  if (appt) {
    await sendConfirmation(appt, tenant).catch((err) => console.error('confirmation email failed for', appt.ref, err.message));
  }
  await mirrorToGoogle({ tenantId: tenant.id, appointmentId })
    .catch((err) => console.error('google mirror deferred', err.message));
}
