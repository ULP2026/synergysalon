/**
 * Karen by text (asked for 2026-10-22): the number clients text to book,
 * move or cancel an appointment, and the team texts to ask what is on their
 * schedule.
 *
 * Who is texting is read from the number they text from: a team member's
 * phone (staff_users.phone) first, then a client's (contacts.phone), matched
 * on the last ten digits so "(813) 555-0101" and "+18135550101" are the same
 * person. That is what lets Karen say "Hi Dina!" and answer "what's on my
 * schedule?" from the book. The number is only trusted because the webhook
 * checks the phone provider's signature before anything here runs.
 *
 * Like the chat in the console, Karen is not a language model: she
 * recognises what people say in a salon ("cancel", "can I move it", "what's
 * on tomorrow", "book a cut") and offers numbered choices, so a reply of "2"
 * always means something definite. Every change goes through the same rules
 * as the website and the guest's own manage page: the same free times
 * (availableSlots), the same database guarantee against double-booking, the
 * same emails and Google copies.
 *
 * Booking a new appointment by text follows ONLINE_BOOKING: while online
 * booking is paused, Karen says so and gives the salon's number. Moving and
 * cancelling an appointment that exists works either way, as on the manage
 * page.
 *
 * Since 2026-10-27, when ANTHROPIC_API_KEY is set, a client's texts are read
 * by Claude Opus 5.5 instead (karen-ai.js), and these rules are what answers
 * if the model cannot: the model only proposes, and a change is still made
 * here, by the same functions, once the client replies yes.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

import { DateTime } from 'luxon';

import { availableSlots } from './availability.js';
import { createBooking } from './booking.js';
import { cardLinkUrl, reusableCard, sendCardLink, withoutLinks } from './card-codes.js';
import { HOLD_MIN, releaseHold } from './card-hold.js';
import { ONLINE_BOOKING, shopFrom } from './config.js';
import { EXCLUSION_VIOLATION, query, transaction } from './db.js';
import { sendCancellation, sendConfirmation, sendKarenAlert, sendReschedule } from './email.js';
import { emailProblem } from './email-check.js';
import { flagFee } from './fees.js';
import { mirrorToGoogle } from './google-mirror.js';
import { canManageTeam } from './auth.js';
import { aiReply, karenAi } from './karen-ai.js';
import { karenInstructions } from './karen-instructions.js';
import { logKaren } from './karen-log.js';
import { toGsm } from './sms-length.js';
import { logClientText } from './client-texts.js';
import { appointmentText } from './sms-notify.js';
import { sendText } from './twilio.js';
import { visitNameSql } from './visit.js';

export { sendText };

/** A conversation left this long is a new one: "2" no longer means the old list. */
const THREAD_TTL_MIN = 30;
/** How far ahead Karen looks for times to offer. */
const OFFER_DAYS = 14;
/** One text's worth of choices. */
const OFFER_COUNT = 5;

/**
 * Run work in a transaction: the caller's own when it passes one already
 * open (a test, which rolls everything back), else a fresh one.
 */
const inTx = (db, fn) => (db.inTransaction ? fn(db) : transaction(fn));

/** The last ten digits: how two ways of writing one number become the same. */
export function phoneKey(value) {
  const digits = String(value || '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : '';
}

export function prettyPhone(value) {
  const k = phoneKey(value);
  return k ? `(${k.slice(0, 3)}) ${k.slice(3, 6)}-${k.slice(6)}` : '';
}

/** The same number, wherever and however it was typed into the app. */
const SAME_PHONE = (column, param) => `right(regexp_replace(${column}, '\\D', '', 'g'), 10) = ${param}::text`;

/**
 * Is this request really from the phone provider? Twilio signs the exact URL
 * it called plus every posted field, sorted, with the account's auth token.
 * Without the token nothing is trusted: anyone could otherwise post a
 * client's number and read their appointments.
 */
export function twilioSignatureOk(url, params, signature, token) {
  if (!token || !signature) return false;
  const data = url + Object.keys(params).sort().map((k) => k + params[k]).join('');
  const want = Buffer.from(createHmac('sha1', token).update(Buffer.from(data, 'utf-8')).digest('base64'));
  const got = Buffer.from(String(signature));
  return want.length === got.length && timingSafeEqual(want, got);
}

/** The salon whose Karen number this text was sent to. */
export async function tenantIdForKarenNumber(to, db = { query }) {
  const key = phoneKey(to);
  if (!key) return null;
  const { rows } = await db.query(
    `SELECT id FROM tenants
      WHERE active AND ${SAME_PHONE("coalesce(to_jsonb(tenants) ->> 'karen_phone', '')", '$1')}
      LIMIT 1`,
    [key],
  );
  return rows[0]?.id ?? null;
}

/**
 * Who is texting: a team member (with their chair in the book, if they have
 * one), else a client, else nobody the salon knows yet.
 */
export async function whoIsTexting(db, tenantId, from) {
  const key = phoneKey(from);
  if (!key) return { kind: 'unknown' };
  const { rows: staff } = await db.query(
    `SELECT u.id, u.name, u.role, u.email, s.id AS stylist_id
       FROM staff_users u
       LEFT JOIN stylists s ON s.staff_user_id = u.id AND s.tenant_id = u.tenant_id
      WHERE u.tenant_id = $1::uuid AND u.status = 'active' AND u.phone <> ''
        AND ${SAME_PHONE('u.phone', '$2')}
      ORDER BY s.active DESC NULLS LAST
      LIMIT 1`,
    [tenantId, key],
  );
  // The admin (the app's one rule, canManageTeam) may change any client's
  // appointment by text; a stylist only those in their own chair.
  if (staff[0]) return { kind: 'staff', ...staff[0], admin: canManageTeam(staff[0]) };
  const { rows: clients } = await db.query(
    `SELECT id, name, email, phone FROM contacts
      WHERE tenant_id = $1::uuid AND phone <> '' AND ${SAME_PHONE('phone', '$2')}
      ORDER BY updated_at DESC
      LIMIT 1`,
    [tenantId, key],
  );
  if (clients[0]) return { kind: 'client', ...clients[0] };
  return { kind: 'unknown' };
}

// ── what people say ──────────────────────────────────────────────────────

const WEEKDAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
const KINDS = {
  color: /colou?r|balayage|highlight|foil|toner|gloss|dye|roots?\b/,
  treatments: /treatment|keratin|olaplex|k18|bond|scalp|brazilian/,
  cuts: /\bcuts?\b|haircut|trim|bang/,
  styling: /styl|blow ?out|updo|bridal|special event|extension/,
};
const YES = /^(y|yes|yeah|yep|yup|sure|ok|okay|confirm|please do|do it|go ahead|correct)\b/;
const NO = /^(n|no|nope|nah|keep it|never ?mind|don'?t)\b/;
const first = (name) => String(name || '').trim().split(/\s+/)[0] || '';
/** "Text" or "Reply to this email": Karen answers email too since 2026-11-06 (karen-email.js). */
const byEmail = (ctx) => ctx?.channel === 'email';
const writeMe = (ctx) => (byEmail(ctx) ? 'Reply to this email' : 'Text me');

/** "today", "tomorrow", "friday", "this week": the days a message asks about, on the salon's clock. */
function daysAsked(t, zone) {
  const today = DateTime.now().setZone(zone).startOf('day');
  if (/\b(this|next) week\b|\bweek\b/.test(t)) {
    return { from: today, to: today.plus({ days: 7 }), label: 'the next 7 days', many: true };
  }
  if (/\btomorrow\b|\btmrw\b/.test(t)) return { from: today.plus({ days: 1 }), to: today.plus({ days: 2 }), label: 'tomorrow' };
  const wd = WEEKDAYS.findIndex((d) => new RegExp(`\\b${d.slice(0, 3)}(${d.slice(3)})?\\b`).test(t));
  if (wd >= 0) {
    const ahead = (wd + 1 - today.weekday + 7) % 7;
    const day = today.plus({ days: ahead });
    return { from: day, to: day.plus({ days: 1 }), label: ahead === 0 ? 'today' : day.toFormat('cccc, LLL d') };
  }
  return { from: today, to: today.plus({ days: 1 }), label: 'today' };
}

const when = (iso, zone) => DateTime.fromJSDate(new Date(iso)).setZone(zone).toFormat("ccc, LLL d 'at' h:mm a");
const clock = (iso, zone) => DateTime.fromJSDate(new Date(iso)).setZone(zone).toFormat('h:mm a');

/** A visit of several services is one appointment; the full list is in its lines or notes. */
function serviceOf(a) {
  const lines = Array.isArray(a.lines) ? a.lines : null;
  if (lines?.length) return lines.map((l) => l.name).join(' + ');
  return (String(a.notes || '').match(/^Services: (.+)$/m) || [])[1] || a.service;
}

// ── the conversation ─────────────────────────────────────────────────────

async function loadThread(db, tenantId, key) {
  const { rows } = await db.query(
    `SELECT state, updated_at > now() - make_interval(mins => $3::int) AS fresh
       FROM karen_threads WHERE tenant_id = $1::uuid AND phone = $2::text`,
    [tenantId, key, THREAD_TTL_MIN],
  );
  return rows[0]?.fresh ? rows[0].state : null;
}

async function saveThread(db, tenantId, key, state) {
  await db.query(
    `INSERT INTO karen_threads (tenant_id, phone, state, updated_at)
     VALUES ($1::uuid, $2::text, $3::jsonb, now())
     ON CONFLICT (tenant_id, phone) DO UPDATE SET state = EXCLUDED.state, updated_at = now()`,
    [tenantId, key, JSON.stringify(state || {})],
  );
}

/**
 * Karen's answer to one text. `tenant` is the salon's row (tenantForUser's
 * columns), `from` the sender's number, `text` what they wrote.
 */
/**
 * The carriers' own keywords, sent as a whole message. The phone provider
 * answers these itself (unsubscribe, help, resubscribe) and blocks texts to
 * a number that has opted out, so Karen stays quiet rather than talk over
 * it. "cancel" alone is one of them: it unsubscribes, which is why Karen
 * asks people to say "cancel my appointment" instead.
 */
const OPT_OUT = new Set(['stop', 'stopall', 'unsubscribe', 'cancel', 'end', 'quit', 'revoke', 'optout']);
const OPT_IN = new Set(['start', 'unstop', 'optin']);
const CARRIER_KEYWORDS = new Set([...OPT_OUT, ...OPT_IN, 'help', 'info']);
const keyword = (text) => String(text || '').trim().toLowerCase().replace(/[^a-z]/g, '');
export const isCarrierKeyword = (text) => CARRIER_KEYWORDS.has(keyword(text));
/**
 * What a carrier keyword does to texting consent: 'out' for STOP and the
 * rest, 'in' for START, UNSTOP and OPTIN (the opt-in keywords registered
 * with the carriers), else null. The provider answers them; the webhook
 * records them, so appointment texts stop when the client says so.
 */
export function consentKeyword(text) {
  const k = keyword(text);
  return OPT_OUT.has(k) ? 'out' : OPT_IN.has(k) ? 'in' : null;
}

/**
 * `ai` is the Anthropic client (a stand-in in tests); by default the real
 * one when ANTHROPIC_API_KEY is set, else none and the rules answer.
 */
export async function karenReply(tenant, from, text, db = { query }, { ai = karenAi() } = {}) {
  if (isCarrierKeyword(text)) return '';
  const key = phoneKey(from);
  const t = String(text || '').trim().toLowerCase().replace(/[’']/g, "'").slice(0, 400);
  const who = await whoIsTexting(db, tenant.id, from);
  const state = key ? await loadThread(db, tenant.id, key) : null;
  // A name the first time in a while: "Hi Dina!" once, not on every reply.
  const hello = state ? '' : who.name ? `Hi ${first(who.name)}! ` : "Hi! I'm Karen, the assistant at " + `${tenant.name}. `;
  const ctx = { tenant, who, key, t, raw: String(text || '').trim().slice(0, 600), db };

  let out;
  try {
    // Clients and, since 2026-10-28, the team: a stylist texts Karen to
    // cancel or move their clients' appointments. Without the model, the
    // rules answer (the team's schedule questions exactly).
    out = ai ? await smart(ctx, state || {}, ai) : await route(ctx, state || {});
  } catch (err) {
    // The database holds a paid visit as it is (071): nothing was changed.
    const paid = err?.code === 'PAID_VISIT';
    if (!paid) console.error('karen-sms failed', err);
    out = paid ? { say: `That visit has already been paid for, so I can't change it by text. Please call the salon${tenant.phone ? ` at ${prettyPhone(tenant.phone) || tenant.phone}` : ''}.`, state: {} } : { say: `Sorry, something went wrong on my end. Please call the salon${tenant.phone ? ` at ${prettyPhone(tenant.phone) || tenant.phone}` : ''}.`, state: {} };
  }
  if (key) await saveThread(db, tenant.id, key, out.state || {});
  // The first reply in a conversation names the salon and says how to stop
  // and get help, as the salon's texting registration (A2P 10DLC) promises
  // the carriers. That line is added here, never left to the model.
  // In the plain alphabet (sms-length.js), so a curly apostrophe from the
  // model does not send the reply at 70 characters a segment.
  const reply = toGsm((out.greeted ? '' : hello) + out.say + (state ? '' : `\n\n${tenant.name}: Reply STOP to opt out, HELP for help.`));
  // A team member's texts are kept for the owner's Message History
  // (2026-10-31); a client's are not part of it.
  if (who.kind === 'staff' && out.say) {
    await logKaren(tenant.id, who, 'text', [{ role: 'user', text: ctx.raw }, { role: 'karen', text: reply }], db);
  }
  // A client's conversation with Karen is on their Activity, under SMS
  // (2026-10-31), beside whatever the team texted them. A card link is kept
  // out of it: the link is a working key to the booking, for the client only.
  if (who.kind === 'client' && out.say) {
    await logClientText(db, { tenantId: tenant.id, contactId: who.id, direction: 'in', kind: 'karen', phone: key, body: ctx.raw });
    await logClientText(db, { tenantId: tenant.id, contactId: who.id, direction: 'out', kind: 'karen', phone: key, body: withoutLinks(reply, out.secrets) });
  }
  return reply;
}

// ── Karen on Claude (karen-ai.js) ────────────────────────────────────────

/** A whole message that only says yes, or only says no: anything more is read by the model. */
const PLAIN_YES = /^(y|yes|yeah|yep|yup|ya|sure|ok|okay|k|confirm|confirmed|please do|do it|go ahead|correct|sounds good|perfect|great)( please| thanks| thank you)?[\s!.]*$/;
const PLAIN_NO = /^(n|no|nope|nah|no thanks|no thank you|never ?mind|keep it|don'?t)[\s!.]*$/;

/**
 * A client's or a team member's text with the model in charge of the conversation. A plain yes
 * to what it proposed is carried out here, not by the model; so is a plain no.
 * If the model fails, the rules answer this one text.
 */
async function smart(ctx, st, ai) {
  const base = st.ai ? st : { ai: true, history: [] };
  const remember = (say, next) => ({
    ...next,
    history: [...(next.history || base.history), { role: 'user', text: ctx.raw }, { role: 'assistant', text: say }].slice(-16),
  });

  if (base.pending && PLAIN_YES.test(ctx.t)) {
    const done = await carryOut(ctx, base.pending);
    // Told to the model next time, so it knows the "All set" was real. A
    // booking held for a card is told as held, not booked, and its link
    // never reaches the model's history.
    const told = done.held ? `${base.pending.summary} (held until the client confirms a card)` : base.pending.summary;
    const record = done.taken ? base.done || [] : [...(base.done || []), told].slice(-5);
    return {
      say: done.say, secrets: done.secrets, greeted: true,
      state: remember(withoutLinks(done.say, done.secrets), { ...base, pending: null, done: record }),
    };
  }
  if (base.pending && PLAIN_NO.test(ctx.t)) {
    const say = 'No problem, nothing has changed. Anything else I can help with?';
    return { say, greeted: true, state: remember(say, { ...base, pending: null }) };
  }
  try {
    const out = await aiReply(ctx, base, { ...AI_DEPS, describe: (a) => describe(a, ctx.tenant.timezone) }, ai);
    return { say: out.say, greeted: true, state: remember(out.say, out.state) };
  } catch (err) {
    // By email nobody is waiting on the phone: no rules answer in Karen's
    // place; the email is left for a person (karen-email.js).
    if (byEmail(ctx)) throw err;
    console.error('karen-ai failed; the rules answer instead', err);
    return route(ctx, {});
  }
}

/**
 * Karen's conversation for another channel (email, 2026-11-06): the same
 * model, tools and YES-to-confirm as by text. `ctx` carries `channel:
 * 'email'`, `email` (the sender's address) and `key` (the conversation's).
 */
export function converse(ctx, state, ai) {
  return smart(ctx, state || {}, ai);
}

/** The yes: the proposal made by the very functions the rules use. */
async function carryOut(ctx, p) {
  const zone = ctx.tenant.timezone;
  if (p.kind === 'book') {
    const { rows: [service] } = await ctx.db.query(
      'SELECT slug, name, category FROM services WHERE tenant_id = $1::uuid AND slug = $2::text AND active',
      [ctx.tenant.id, p.service],
    );
    if (service && ctx.who.kind === 'staff') return deskBook(ctx, service, p);
    if (!service || !ONLINE_BOOKING) return { say: 'Sorry, I can\'t book that by text right now. Please call the salon.' };
    const out = await bookIt(ctx, service, p.start, p.name, { stylistSlug: p.stylist, offerAgain: false });
    if (!out.taken) await noteOnClient(ctx, `Booked by text with Karen: ${service.name}, ${when(p.start, zone)}.`);
    return out;
  }
  const a = await appointmentById(ctx, p.id);
  if (!a) return { say: 'That appointment has already been changed. Ask me "what are my appointments?" to see where things stand.' };
  const staff = ctx.who.kind === 'staff';
  const by = staff ? `, asked by ${ctx.who.name}` : '';
  if (p.kind === 'cancel') {
    const out = await cancelIt(ctx, a);
    await noteOnClient(ctx, `Cancelled by text with Karen${by}: ${describe(a, zone)}.`, a.contact_id);
    // cancelIt speaks to the client; the stylist is told the client was.
    if (staff && !/already/.test(out.say)) {
      return { ...out, say: `Done: ${a.client}'s ${describe(a, zone)} is cancelled. The client gets the usual notice (email, and a text if they opted in).` };
    }
    return out;
  }
  const out = await moveIt(ctx, a, p.start, { offerAgain: false });
  if (!out.taken) await noteOnClient(ctx, `Moved by text with Karen${by}: ${describe(a, zone)} to ${when(p.start, zone)}.`, a.contact_id);
  if (staff && !out.taken) {
    return { ...out, say: `All set: ${a.client}'s ${serviceOf(a)} with ${first(a.stylist)} is now ${when(p.start, zone)}. The client gets the usual notice (email, and a text if they opted in).` };
  }
  return out;
}

/** A dated line on the client's notes, newest first, as the contact form leaves one. */
async function noteOnClient(ctx, text, contactId = ctx.who.kind === 'client' ? ctx.who.id : null) {
  if (!contactId) return;
  const stamp = new Date().toISOString().replace('T', ' ').slice(0, 16);
  await ctx.db.query(
    `UPDATE contacts
        SET notes = CASE WHEN coalesce(notes, '') = '' THEN $2 ELSE $2 || E'\\n\\n' || notes END,
            updated_at = now()
      WHERE id = $1::uuid`,
    [contactId, `${stamp} UTC · ${text}`],
  ).catch((err) => console.error('karen note failed', err));
}

/**
 * The free times for a new visit, or for moving `a` (same stylist, its own
 * length), as availableSlots gives them to a guest. A service nobody offers
 * online is no times rather than an error.
 */
async function freeDays(client, tenant, { appointment: a, serviceSlug, stylistSlug, from, to, desk = false }) {
  // A team member texting books as the front desk does (2026-10-31): any
  // free time, not limited by Google, from now; a client by the online rules.
  const rules = desk ? { minLeadMin: 0 } : { google: true };
  try {
    const { days } = await availableSlots(client, tenant, a ? {
      serviceSlug: a.service_slug,
      stylistSlug: a.stylist_slug,
      fromDate: from,
      toDate: to,
      excludeAppointmentId: a.id,
      ...rules,
      length: { durationMin: a.duration_min, bufferMin: a.buffer_min, breaks: a.breaks },
    } : { serviceSlug, stylistSlug, fromDate: from, toDate: to, ...rules });
    return days;
  } catch (err) {
    if (err.status === 404 || err.status === 400) return [];
    throw err;
  }
}

/** Times as the model is shown them: a few a day across the range, and who has each. */
async function openTimes(ctx, opts) {
  return inTx(ctx.db, async (client) => {
    const days = await freeDays(client, ctx.tenant, { ...opts, desk: ctx.who.kind === 'staff' });
    const picked = [];
    for (const d of days) {
      const slots = d.slots || [];
      // Morning, middle and end of the day, so "after work" has something.
      const idx = [...new Set([0, Math.floor(slots.length / 2), slots.length - 1])].filter((i) => i >= 0 && i < slots.length);
      for (const i of idx) if (picked.length < 12) picked.push(slots[i]);
      if (picked.length >= 12) break;
    }
    const ids = [...new Set(picked.flatMap((s) => s.stylistIds || []))];
    const { rows } = ids.length
      ? await client.query('SELECT id, name FROM stylists WHERE id = ANY($1::uuid[])', [ids])
      : { rows: [] };
    const names = new Map(rows.map((r) => [r.id, first(r.name)]));
    return picked.map((s) => ({ start: s.start, with: (s.stylistIds || []).map((id) => names.get(id)).filter(Boolean).join(', ') }));
  });
}

/** Is this exact start still free? Asked again at proposal, and again by bookIt and moveIt on yes. */
async function stillFree(ctx, { appointment: a, serviceSlug, stylistSlug, start }) {
  const at = DateTime.fromISO(String(start || ''), { setZone: true });
  if (!at.isValid) return false;
  const day = at.setZone(ctx.tenant.timezone).toISODate();
  const days = await inTx(ctx.db, (client) => freeDays(client, ctx.tenant, {
    appointment: a, serviceSlug, stylistSlug, from: day, to: day, desk: ctx.who.kind === 'staff',
  }));
  return days.flatMap((d) => d.slots || []).some((s) => DateTime.fromISO(s.start).toMillis() === at.toMillis());
}

/** What the model may know: the menu (no prices), who can be booked, and this texter's own visits. */
async function facts(ctx) {
  const { tenant, db } = ctx;
  const { rows: services } = await db.query(
    'SELECT slug, name, category FROM services WHERE tenant_id = $1::uuid AND active ORDER BY category, name',
    [tenant.id],
  );
  // A team member who is not the owner books only into their own chair.
  const own = ctx.who.kind === 'staff' && !ctx.who.admin;
  const { rows: stylists } = await db.query(
    `SELECT slug, name FROM stylists
      WHERE tenant_id = $1::uuid AND active AND (to_jsonb(stylists) ->> 'removed_at') IS NULL
        AND (NOT $2::boolean OR id = $3::uuid)
      ORDER BY name`,
    [tenant.id, own, ctx.who.stylist_id || null],
  );
  // The team books as the desk does, so online booking being paused does
  // not stop them; clients follow ONLINE_BOOKING.
  return {
    services, stylists, upcoming: await upcoming(ctx), bookingOpen: ONLINE_BOOKING || ctx.who.kind === 'staff',
    // The owner's notes for her (Settings, Karen AI), after her own rules.
    instructions: await karenInstructions(tenant.id, db),
  };
}

async function alert(ctx, { reason, summary, transcript }) {
  await sendKarenAlert({
    name: ctx.who.name || '',
    phone: byEmail(ctx) ? (ctx.who.phone || '') : (prettyPhone(ctx.key) || ''),
    email: byEmail(ctx) ? ctx.email : '',
    known: ctx.who.kind === 'client',
    reason,
    summary,
    transcript,
  }, ctx.tenant);
}

const AI_DEPS = { facts, openTimes, stillFree, alert, clientFor };

async function route(ctx, state) {
  const { t, who } = ctx;
  if (/^(menu|help|start over|restart|hi|hey|hello|hiya|good (morning|afternoon|evening))\b[\s!.?]*$/.test(t)) {
    return menu(ctx);
  }
  // A reply to the question standing, if it is one.
  const step = STEPS[state.step];
  if (step) {
    const done = await step(ctx, state);
    if (done) return done;
  }
  if (who.kind === 'staff' && /\bcancel|reschedul|\bmove\b/.test(t)) {
    return { say: 'To move or cancel a client\'s appointment, open it on Appt. Book in the app. Here I can tell you what\'s on your schedule: try "today" or "tomorrow".', state: {} };
  }
  if (/\bcancel/.test(t)) return pickAppointment(ctx, 'cancel');
  if (/reschedul|\bmove\b|\bchange\b|different (time|day)|another (time|day)|push (it )?back|earlier|later/.test(t)) {
    return pickAppointment(ctx, 'move');
  }
  if (who.kind === 'staff' && /schedul|appointment|what'?s on|whats on|\bmy day\b|today|tomorrow|week|booked|clients?|calendar|\b(mon|tue|wed|thu|fri|sat|sun)/.test(t)) {
    return staffSchedule(ctx);
  }
  if (/\bbook\b|make an? appointment|schedule me|get me in|fit me in|opening|availab|free time|come in/.test(t)
      || Object.values(KINDS).some((re) => re.test(t))) {
    return startBooking(ctx);
  }
  if (/appointment|schedul|what'?s on|whats on|when is|upcoming|booked|calendar|today|tomorrow/.test(t)) {
    return myAppointments(ctx);
  }
  return menu(ctx, true);
}

function menu({ who }, unsure = false) {
  const lead = unsure ? "I didn't quite catch that. " : '';
  if (who.kind === 'staff') {
    return { say: `${lead}I can tell you what's on your schedule. Try "today", "tomorrow", "Friday" or "this week".`, state: {} };
  }
  return {
    say: `${lead}I can book an appointment, tell you when yours is, or move or cancel it. Just say "book", "my appointments", "reschedule" or "cancel my appointment".`,
    state: {},
  };
}

// ── the team: what's on the schedule ─────────────────────────────────────

async function staffSchedule({ tenant, who, t, db }) {
  const zone = tenant.timezone;
  const span = daysAsked(t, zone);
  const mine = Boolean(who.stylist_id);
  const { rows } = await db.query(
    `SELECT a.starts_at, a.guest_name, ${visitNameSql()} AS service, s.name AS stylist, a.notes,
            to_jsonb(a) -> 'services' AS lines
       FROM appointments a
       JOIN services v ON v.id = a.service_id
       JOIN stylists s ON s.id = a.stylist_id
      WHERE a.tenant_id = $1::uuid AND a.status NOT IN ('cancelled')
        AND a.starts_at >= $2::timestamptz AND a.starts_at < $3::timestamptz
        AND ($4::uuid IS NULL OR a.stylist_id = $4::uuid)
      ORDER BY a.starts_at
      LIMIT 40`,
    // The owner with no chair asks about the salon's day; anyone else only
    // ever about their own (asked for 2026-11-03), nothing if they have none.
    [tenant.id, span.from.toISO(), span.to.toISO(), who.admin ? (who.stylist_id || null) : (who.stylist_id || '00000000-0000-0000-0000-000000000000')],
  );
  // Somebody with no chair of their own (the owner, the front desk) asks
  // about the salon's day; a stylist about theirs.
  const whose = mine ? 'you have' : 'the salon has';
  if (!rows.length) {
    return { say: `Nothing booked ${span.label}${mine ? ' for you' : ''}. Enjoy the breathing room!`, state: {} };
  }
  const line = (r) => `${span.many ? DateTime.fromJSDate(new Date(r.starts_at)).setZone(zone).toFormat('ccc ') : ''}`
    + `${clock(r.starts_at, zone)} ${first(r.guest_name)}${r.guest_name.trim().includes(' ') ? ` ${r.guest_name.trim().split(/\s+/).pop()[0]}.` : ''}, ${serviceOf(r)}`
    + `${mine ? '' : ` (${first(r.stylist)})`}`;
  const shown = rows.slice(0, 8).map(line);
  const more = rows.length > shown.length ? `\n…and ${rows.length - shown.length} more.` : '';
  return {
    say: `${span.label[0].toUpperCase()}${span.label.slice(1)} ${whose} ${rows.length} appointment${rows.length === 1 ? '' : 's'}:\n${shown.join('\n')}${more}`,
    state: {},
  };
}

// ── clients: their appointments ──────────────────────────────────────────

async function upcoming({ tenant, who, db }) {
  if (who.kind === 'staff') return chairAhead({ tenant, who, db });
  if (who.kind !== 'client') return [];
  const { rows } = await db.query(
    `SELECT a.id, a.ref, a.starts_at, a.duration_min, a.buffer_min, a.breaks, a.notes,
            to_jsonb(a) -> 'services' AS lines,
            s.name AS stylist, s.slug AS stylist_slug, ${visitNameSql()} AS service, v.slug AS service_slug
       FROM appointments a
       JOIN stylists s ON s.id = a.stylist_id
       JOIN services v ON v.id = a.service_id
      WHERE a.tenant_id = $1::uuid AND a.contact_id = $2::uuid
        AND a.status = 'booked' AND a.starts_at > now()
      ORDER BY a.starts_at
      LIMIT 5`,
    [tenant.id, who.id],
  );
  return rows;
}

/**
 * The two weeks ahead a team member may change by text: the whole salon's,
 * whatever their role (asked for 2026-10-31: every stylist and the owner
 * books, moves and cancels by text, as anyone on the team can on Appt.
 * Book). It used to be their own chair's, or the whole salon's for the
 * admin. Same columns as a client's list, plus the client.
 */
async function chairAhead({ tenant, who, db }) {
  const { rows } = await db.query(
    `SELECT a.id, a.ref, a.starts_at, a.duration_min, a.buffer_min, a.breaks, a.notes, a.contact_id,
            to_jsonb(a) -> 'services' AS lines, a.guest_name AS client,
            s.name AS stylist, s.slug AS stylist_slug, ${visitNameSql()} AS service, v.slug AS service_slug
       FROM appointments a
       JOIN stylists s ON s.id = a.stylist_id
       JOIN services v ON v.id = a.service_id
      WHERE a.tenant_id = $1::uuid AND a.status = 'booked'
        AND a.starts_at > now() AND a.starts_at < now() + interval '14 days'
        -- The owner the whole salon; anyone else their own chair only
        -- (asked for 2026-11-03, scope.js).
        AND ($2::boolean OR a.stylist_id = $3::uuid)
      ORDER BY a.starts_at
      LIMIT 40`,
    [tenant.id, Boolean(who?.admin), who?.stylist_id || null],
  );
  return rows;
}

const describe = (a, zone) => `${serviceOf(a)} with ${first(a.stylist)} on ${when(a.starts_at, zone)}`;

async function myAppointments(ctx) {
  const list = await upcoming(ctx);
  const zone = ctx.tenant.timezone;
  if (ctx.who.kind !== 'client') {
    return { say: "I don't have this number on file yet, so I can't see any appointments for it. Text \"book\" to make one, or call the salon.", state: {} };
  }
  if (!list.length) return { say: 'You have no upcoming appointments. Text "book" to make one!', state: {} };
  return {
    say: `Here's what you have coming up:\n${list.map((a) => `• ${describe(a, zone)}`).join('\n')}\nText "reschedule" or "cancel my appointment" to change one.`,
    state: {},
  };
}

/** Which appointment to cancel or move: straight on when there is one, a numbered list when there are several. */
async function pickAppointment(ctx, purpose) {
  const list = await upcoming(ctx);
  const zone = ctx.tenant.timezone;
  if (ctx.who.kind !== 'client') {
    return { say: "I don't have this number on file, so I can't find an appointment for it. Please call the salon and they'll sort it out.", state: {} };
  }
  if (!list.length) return { say: "I don't see any upcoming appointments for you, so there's nothing to change.", state: {} };
  // "Move my haircut": when what they said names just one of them, that one.
  const named = list.length > 1 ? list.filter((a) => mentions(ctx.t, a)) : [];
  const one = list.length === 1 ? list[0] : named.length === 1 ? named[0] : null;
  if (one) return purpose === 'cancel' ? askCancel(one, zone) : offerMove(ctx, one);
  return {
    say: `Which appointment would you like to ${purpose === 'cancel' ? 'cancel' : 'move'}?\n`
      + `${list.map((a, i) => `${i + 1}. ${describe(a, zone)}`).join('\n')}\nReply with its number.`,
    state: { step: 'pick', purpose, ids: list.map((a) => a.id) },
  };
}

/** Does the message name this appointment's service, or its kind ("the haircut", "my color")? */
function mentions(t, a) {
  const name = serviceOf(a).toLowerCase();
  if (name.split(/[^a-z']+/).some((w) => w.length > 3 && t.includes(w.replace(/'s$/, '')))) return true;
  return Object.values(KINDS).some((re) => re.test(t) && re.test(name));
}

function askCancel(a, zone) {
  return {
    say: `Cancel your ${describe(a, zone)}? Reply YES to cancel, or NO to keep it.`,
    state: { step: 'cancelYes', id: a.id },
  };
}

/** Times on the same stylist, at the appointment's own length: what the manage page would offer. */
async function offerMove(ctx, a, day = null) {
  const { tenant } = ctx;
  const zone = tenant.timezone;
  const today = DateTime.now().setZone(zone).startOf('day');
  const from = day || today;
  const to = day || today.plus({ days: OFFER_DAYS - 1 });
  const offers = await inTx(ctx.db, async (client) => {
    try {
      const { days } = await availableSlots(client, tenant, {
        serviceSlug: a.service_slug,
        stylistSlug: a.stylist_slug,
        fromDate: from.toISODate(),
        toDate: to.toISODate(),
        excludeAppointmentId: a.id,
        google: true,
        length: { durationMin: a.duration_min, bufferMin: a.buffer_min, breaks: a.breaks },
      });
      return spread(days, day ? OFFER_COUNT : 2);
    } catch (err) {
      if (err.status === 404) return [];
      throw err;
    }
  });
  if (!offers.length) {
    return {
      say: day ? `${first(a.stylist)} has nothing free ${day.toFormat('cccc, LLL d')}. Try another day, or reply MORE for the next openings.`
        : `${first(a.stylist)} has no openings in the next two weeks. Please call the salon and they'll find you a time.`,
      state: day ? { step: 'moveTimes', id: a.id, offers: [] } : {},
    };
  }
  return {
    say: `Your ${serviceOf(a)} with ${first(a.stylist)} is ${when(a.starts_at, zone)}. Here are the next openings:\n`
      + `${offers.map((s, i) => `${i + 1}. ${when(s, zone)}`).join('\n')}\nReply with a number, or a day like "Friday".`,
    state: { step: 'moveTimes', id: a.id, offers },
  };
}

/** A few times worth choosing from: at most `perDay` a day, so the list reaches across the week. */
function spread(days, perDay) {
  const out = [];
  for (const d of days) {
    const slots = d.slots || [];
    const picks = perDay >= slots.length ? slots
      : [slots[0], ...(perDay > 1 ? [slots[Math.floor(slots.length / 2)]] : [])].slice(0, perDay);
    for (const s of picks) if (out.length < OFFER_COUNT && !out.includes(s.start)) out.push(s.start);
    if (out.length >= OFFER_COUNT) break;
  }
  return out;
}

async function appointmentById(ctx, id) {
  return (await upcoming(ctx)).find((a) => a.id === id) || null;
}

async function cancelIt(ctx, a) {
  const { tenant } = ctx;
  const appt = await inTx(ctx.db, async (client) => {
    const { rows } = await client.query(
      `UPDATE appointments SET status = 'cancelled', cancelled_at = now(), updated_at = now()
        WHERE id = $1::uuid AND tenant_id = $2::uuid AND status = 'booked' AND starts_at > now()
        RETURNING *`,
      [a.id, tenant.id],
    );
    // A late cancel by text, the client's or a team member's on their behalf,
    // puts its fee up for review as the manage page and the desk do, in the
    // same transaction as the cancel. flagFee judges the row as it was
    // before: the UPDATE's own WHERE proves it was booked and not yet started.
    if (rows[0]) {
      await flagFee(client, tenant, { ...rows[0], status: 'booked' }, 'late_cancel', {
        userId: ctx.who.kind === 'staff' ? ctx.who.id : null, via: 'karen',
      });
    }
    return rows[0] ? { ...rows[0], stylist_name: a.stylist, stylist_slug: a.stylist_slug, service_name: a.service, service_slug: a.service_slug, lines: a.lines } : null;
  });
  if (!appt) return { say: 'That appointment has already been changed. Ask me for your appointments to see where things stand.', state: {} };
  await afterChange(appt, () => sendCancellation(appt, tenant));
  return { say: `Done: your ${describe(a, tenant.timezone)} is cancelled. ${writeMe(ctx)} whenever you'd like to come back in.`, state: {} };
}

async function moveIt(ctx, a, start, { offerAgain = true } = {}) {
  const { tenant } = ctx;
  const zone = tenant.timezone;
  const startsAt = DateTime.fromISO(start, { setZone: true }).setZone(zone);
  let appt;
  try {
    appt = await inTx(ctx.db, async (client) => {
      // The time again, fresh: it was offered minutes ago and somebody may
      // have taken it since.
      const { days } = await availableSlots(client, tenant, {
        serviceSlug: a.service_slug,
        stylistSlug: a.stylist_slug,
        fromDate: startsAt.toISODate(),
        toDate: startsAt.toISODate(),
        excludeAppointmentId: a.id,
        ...(ctx.who.kind === 'staff' ? { minLeadMin: 0 } : { google: true }),
        length: { durationMin: a.duration_min, bufferMin: a.buffer_min, breaks: a.breaks },
      });
      const slot = days.flatMap((d) => d.slots).find((s) => DateTime.fromISO(s.start).toMillis() === startsAt.toMillis());
      if (!slot) return null;
      const { rows } = await client.query(
        `UPDATE appointments
            SET starts_at = $2::timestamptz, stylist_id = $3::uuid,
                during = tstzrange($2::timestamptz,
                                   $2::timestamptz + make_interval(mins => duration_min + buffer_min), '[)'),
                updated_at = now()
          WHERE id = $1::uuid AND status = 'booked'
          RETURNING *`,
        [a.id, startsAt.toISO(), slot.stylistIds[0]],
      );
      return rows[0] ? { ...rows[0], stylist_name: a.stylist, stylist_slug: a.stylist_slug, service_name: a.service, service_slug: a.service_slug, lines: a.lines } : null;
    });
  } catch (err) {
    if (err.code !== EXCLUSION_VIOLATION) throw err;
    appt = null;
  }
  if (!appt) {
    // With the model talking, a numbered list would be a step it knows
    // nothing about: it is asked to look again instead.
    if (!offerAgain) return { say: 'Sorry, that time was just taken. Want me to find you another one?', taken: true, state: {} };
    const again = await offerMove(ctx, a);
    return { say: `Sorry, that time was just taken. ${again.say}`, state: again.state };
  }
  await afterChange(appt, () => sendReschedule(appt, a.starts_at, tenant));
  return { say: `All set! Your ${serviceOf(a)} with ${first(a.stylist)} is now ${when(appt.starts_at, zone)}. See you then!`, state: {} };
}

/** The change is committed; the email and the Google copy are courtesies on top. */
async function afterChange(appt, email) {
  try { await email(); } catch (err) { console.error('karen-sms email failed for', appt.ref, err); }
  await mirrorToGoogle({ appointmentId: appt.id }).catch((err) => console.error('google mirror deferred for', appt.ref, err));
}

// ── clients: a new booking ───────────────────────────────────────────────

async function startBooking(ctx) {
  const { tenant, t, db } = ctx;
  if (ctx.who.kind === 'staff') {
    return { say: 'To book a client, use New appointment in the app. I can tell you what\'s on your schedule here: try "today" or "tomorrow".', state: {} };
  }
  if (!ONLINE_BOOKING) {
    return {
      say: `Booking by text opens soon! For now, please call the salon${tenant.phone ? ` at ${prettyPhone(tenant.phone) || tenant.phone}` : ''} and they'll get you in.`,
      state: {},
    };
  }
  const { rows: services } = await db.query(
    `SELECT slug, name, category FROM services
      WHERE tenant_id = $1::uuid AND active ORDER BY category, name`,
    [tenant.id],
  );
  const named = services.find((s) => t.includes(s.name.toLowerCase()));
  if (named) return offerBook(ctx, named);
  const kind = Object.keys(KINDS).find((k) => KINDS[k].test(t));
  const choices = kind ? services.filter((s) => s.category === kind) : [];
  if (choices.length === 1) return offerBook(ctx, choices[0]);
  if (choices.length) {
    const list = choices.slice(0, 8);
    return {
      say: `Lovely! Which one?\n${list.map((s, i) => `${i + 1}. ${s.name}`).join('\n')}\nReply with its number.`,
      state: { step: 'bookService', options: list },
    };
  }
  return {
    say: 'Happy to book you in! What would you like: a color, a cut, a treatment or styling?',
    state: { step: 'bookKind' },
  };
}

async function offerBook(ctx, service, day = null) {
  const { tenant } = ctx;
  const zone = tenant.timezone;
  const today = DateTime.now().setZone(zone).startOf('day');
  const offers = await inTx(ctx.db, async (client) => {
    try {
      const { days } = await availableSlots(client, tenant, {
        serviceSlug: service.slug,
        fromDate: (day || today).toISODate(),
        toDate: (day || today.plus({ days: OFFER_DAYS - 1 })).toISODate(),
        google: true,
      });
      return spread(days, day ? OFFER_COUNT : 2);
    } catch (err) {
      if (err.status === 404) return [];
      throw err;
    }
  });
  if (!offers.length) {
    return {
      say: day ? `Nothing is free for ${service.name} ${day.toFormat('cccc, LLL d')}. Try another day?`
        : `There are no online openings for ${service.name} in the next two weeks. Please call the salon and they'll find you a time.`,
      state: day ? { step: 'bookTimes', service, offers: [] } : {},
    };
  }
  return {
    say: `Here are the next openings for ${service.name}:\n${offers.map((s, i) => `${i + 1}. ${when(s, zone)}`).join('\n')}\nReply with a number, or a day like "Saturday".`,
    state: { step: 'bookTimes', service, offers },
  };
}

/**
 * A team member's booking by text, after their YES (2026-10-31): made as the
 * front desk makes one (channel staff, booked by them, through Karen), for
 * the client the proposal found or will add, who gets the usual
 * confirmation.
 */
async function deskBook(ctx, service, p) {
  const { tenant, who } = ctx;
  // Into their own chair only, unless they are the owner (scope.js).
  if (!who.admin) {
    const { rows: own } = await ctx.db.query('SELECT slug FROM stylists WHERE id = $1::uuid', [who.stylist_id || null]);
    if (!own[0]) return { say: 'You have no chair to book into yet, so I can\'t book this one. The salon owner can set that up.', state: {} };
    p = { ...p, stylist: own[0].slug };
  }
  // clientFor checked it when proposed; checked again here, since what
  // carries it out is the proposal as stored.
  const slip = p.email ? emailProblem(p.email) : null;
  if (slip) return { say: `I didn't book it: ${slip} Send me the right address, or just their phone number, and I'll set it up again.`, state: {} };
  let appt;
  try {
    appt = await inTx(ctx.db, (client) => createBooking(client, tenant, {
      serviceSlug: service.slug,
      stylistSlug: p.stylist || null,
      start: p.start,
      guestName: p.name,
      guestEmail: p.email || '',
      guestPhone: p.phone || '',
      contactId: p.contactId || null,
      notes: `Booked by text with Karen, asked by ${who.name}.`,
      channel: 'staff',
      bookedBy: who.id,
      via: 'karen',
      minLeadMin: 0,
      holdMin: HOLD_MIN.staff,
    }));
  } catch (err) {
    if (err.status !== 409) throw err;
    return { say: 'Sorry, that time was just taken. Want me to find another one?', taken: true, state: {} };
  }
  // A stylist the no-show policy covers: held, and the link goes to the
  // client (where their saved card was saved, else the booking's own
  // address; sendCardLink). The team member is told it waits for the card
  // and is never given the link, which is the client's alone.
  if (appt.hold_until) {
    const link = await sendCardLink(ctx.db, tenant, appt.id);
    await mirrorToGoogle().catch((err) => console.error('google mirror deferred for', appt.ref, err));
    const how = link.channel === 'sms' ? 'by text' : 'by email';
    return {
      say: "Booked, waiting for the client's card. "
        + `${first(p.name)}'s ${service.name} with ${first(appt.stylist_name)} on ${when(appt.starts_at, tenant.timezone)} `
        + `is held until ${when(appt.hold_until, tenant.timezone)}. `
        + (link.sent ? `I sent them a link ${how} to confirm their card.`
          : "I couldn't send them the link: there's no email, or no texting consent, on file. Send it from the visit in the app."),
      held: true,
      state: {},
    };
  }
  try { await sendConfirmation(appt, tenant); } catch (err) { console.error('karen-sms confirmation failed for', appt.ref, err); }
  await mirrorToGoogle().catch((err) => console.error('google mirror deferred for', appt.ref, err));
  return {
    say: `All set: ${first(p.name)}'s ${service.name} with ${first(appt.stylist_name)} is booked for ${when(appt.starts_at, tenant.timezone)}. `
      + 'They get the usual confirmation.',
    state: {},
  };
}

/**
 * The client a team member is booking for, by what they gave: an email or
 * phone (matched, or a new client from it, as the desk does), else one
 * client on file by that exact name. Returns { contactId, phone, email } or
 * { error } for the model to put to them.
 */
export async function clientFor(ctx, { name, phone, email }) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  // The same check as the desk's (email-check.js, 2026-11-12): a typed slip
  // is put back to the team member before anything is proposed.
  const slip = cleanEmail ? emailProblem(cleanEmail) : null;
  if (slip) return { error: `${slip} Ask them for the right address, or propose again with just their phone number.` };
  const cleanPhone = phoneKey(phone || '') ? prettyPhone(phoneKey(phone)) : '';
  if (cleanEmail || cleanPhone) return { contactId: null, phone: cleanPhone, email: cleanEmail };
  const { rows } = await ctx.db.query(
    `SELECT id, name, phone, email FROM contacts
      WHERE tenant_id = $1::uuid AND lower(btrim(name)) = lower(btrim($2::text))
      ORDER BY created_at LIMIT 3`,
    [ctx.tenant.id, String(name || '')],
  );
  if (rows.length === 1) return { contactId: rows[0].id, phone: rows[0].phone || '', email: rows[0].email || '' };
  if (rows.length > 1) return { error: `There are ${rows.length} clients called ${name}. Ask for their phone number so you book the right one.` };
  return { error: `${name} is not on file yet. Ask for their phone number or email so the salon can add them, then propose again with it.` };
}

async function bookIt(ctx, service, start, name, { stylistSlug = null, offerAgain = true } = {}) {
  const { tenant, who, key } = ctx;
  // The confirmation goes to the email on file, else the one they wrote
  // from, whichever can receive mail (email-check.js, 2026-11-12). An online
  // booking must carry an email (the database refuses one without), so with
  // neither Karen says why and sends them to the salon: before, a slip like
  // "gmail.conm" was booked and "sent", and no email at all was a bare error.
  const onFile = String(who.email || '').trim().toLowerCase();
  const guestEmail = [onFile, String(ctx.email || '').trim().toLowerCase()].find((e) => e && !emailProblem(e)) || '';
  if (!guestEmail) {
    const phone = tenant.phone ? ` at ${prettyPhone(tenant.phone) || tenant.phone}` : '';
    return {
      say: onFile
        ? `I couldn't book that yet: the email we have for you, ${onFile}, doesn't look right, and your confirmation goes there. Please call the salon${phone} and they'll book you and fix it.`
        : `I couldn't book that yet: there's no email on file for your confirmation. Please call the salon${phone} and they'll book you.`,
      state: {},
    };
  }
  let appt;
  try {
    appt = await inTx(ctx.db, (client) => createBooking(client, tenant, {
      serviceSlug: service.slug,
      stylistSlug,
      start,
      guestName: name,
      guestEmail,
      guestPhone: byEmail(ctx) ? (who.phone || '') : (prettyPhone(key) || ''),
      contactId: who.kind === 'client' ? who.id : null,
      notes: byEmail(ctx) ? 'Booked by email with Karen.' : 'Booked by text with Karen.',
      channel: 'online',
      via: 'karen',
      holdMin: HOLD_MIN.staff,
    }));
  } catch (err) {
    if (err.status !== 409) throw err;
    if (!offerAgain) return { say: 'Sorry, that time was just taken. Want me to find you another one?', taken: true, state: {} };
    const again = await offerBook(ctx, service);
    return { say: `Sorry, that time was just taken. ${again.say}`, state: again.state };
  }
  // A stylist the no-show policy covers: not confirmed but held, and the
  // link goes back in this very conversation. No confirmation until the card.
  if (appt.hold_until) return heldForCard(ctx, appt, service, name);
  try { await sendConfirmation(appt, tenant); } catch (err) { console.error('karen-sms confirmation failed for', appt.ref, err); }
  await mirrorToGoogle().catch((err) => console.error('google mirror deferred for', appt.ref, err));
  return {
    say: `You're booked, ${first(name)}! ${service.name} with ${first(appt.stylist_name)} on ${when(appt.starts_at, tenant.timezone)}. `
      + `${writeMe(ctx)} any time to move or cancel it.`,
    state: {},
  };
}

/**
 * The reply for a booking held for a card. The link may show the client's
 * saved card only when this conversation is with the place that card was
 * saved under (its phone by text, its email by email): a contact is found by
 * phone or email alone, so anything else is no proof of whose card it is,
 * and gets a link that only adds a new card. The link is returned in
 * `secrets` too, so nothing kept (the Activity, the model's history) holds it.
 */
async function heldForCard(ctx, appt, service, name) {
  const { tenant, db } = ctx;
  const zone = tenant.timezone;
  let saved = false;
  if (appt.contact_id && await reusableCard(db, tenant.id, appt.contact_id)) {
    const { rows: [c] } = await db.query(
      `SELECT to_jsonb(c) ->> 'card_email' AS card_email, to_jsonb(c) ->> 'card_phone' AS card_phone
         FROM contacts c WHERE c.id = $1::uuid AND c.tenant_id = $2::uuid`,
      [appt.contact_id, tenant.id],
    );
    saved = byEmail(ctx)
      ? Boolean(ctx.email) && String(c?.card_email || '').trim().toLowerCase() === String(ctx.email).trim().toLowerCase()
      : Boolean(ctx.key) && phoneKey(c?.card_phone) === ctx.key;
  }
  let url;
  try {
    url = cardLinkUrl(appt, { saved, origin: shopFrom(tenant).site });
  } catch (err) {
    // Nowhere to send them: the time goes back rather than sitting held for
    // somebody who cannot finish.
    console.error('card link unavailable for', appt.ref, err.message);
    await releaseHold(db, appt.id, 'card unavailable');
    return { say: "Sorry, I couldn't hold that time for you just now. Please call the salon at 813.654.2055 and they'll book you.", state: {} };
  }
  await mirrorToGoogle().catch((err) => console.error('google mirror deferred for', appt.ref, err));
  return {
    say: `Almost done, ${first(name)}! Your ${service.name} with ${first(appt.stylist_name)} on ${when(appt.starts_at, zone)} `
      + `is held for you until ${when(appt.hold_until, zone)}. Tap to confirm your card: ${url}`,
    secrets: [url],
    held: true,
    state: {},
  };
}

// ── answers to the question standing ─────────────────────────────────────

const number = (t) => { const m = t.match(/^\s*#?(\d{1,2})\b/); return m ? Number(m[1]) : null; };

const STEPS = {
  async pick(ctx, st) {
    const n = number(ctx.t);
    if (!n) {
      // Something else entirely ("book", "my appointments") goes on; anything
      // else ("yes", "the first one?") is asked again, not misunderstood.
      if (/cancel|reschedul|\bmove\b|\bbook\b|appointment|schedul|menu|help/.test(ctx.t)) return null;
      return { say: `Please reply with the number of the appointment, from 1 to ${st.ids.length}.`, state: st };
    }
    const a = st.ids[n - 1] && await appointmentById(ctx, st.ids[n - 1]);
    if (!a) return { say: `Please reply with a number from 1 to ${st.ids.length}.`, state: st };
    return st.purpose === 'cancel' ? askCancel(a, ctx.tenant.timezone) : offerMove(ctx, a);
  },

  async cancelYes(ctx, st) {
    const a = await appointmentById(ctx, st.id);
    if (!a) return { say: 'That appointment has already been changed. Text "my appointments" to see where things stand.', state: {} };
    if (YES.test(ctx.t)) return cancelIt(ctx, a);
    if (NO.test(ctx.t)) return { say: `No problem, your ${describe(a, ctx.tenant.timezone)} stays as it is.`, state: {} };
    return null;
  },

  async moveTimes(ctx, st) {
    const a = await appointmentById(ctx, st.id);
    if (!a) return null;
    const n = number(ctx.t);
    if (n && st.offers[n - 1]) return moveIt(ctx, a, st.offers[n - 1]);
    if (n) return { say: `Please reply with a number from 1 to ${st.offers.length}, or a day like "Friday".`, state: st };
    if (/\bmore\b|other|next/.test(ctx.t)) return offerMove(ctx, a);
    if (/\b(mon|tue|wed|thu|fri|sat|sun)|tomorrow|today/.test(ctx.t)) return offerMove(ctx, a, daysAsked(ctx.t, ctx.tenant.timezone).from);
    if (NO.test(ctx.t)) return { say: 'No problem, your appointment stays as it is.', state: {} };
    return null;
  },

  async bookKind(ctx) {
    if (!Object.values(KINDS).some((re) => re.test(ctx.t))) return null;
    return startBooking(ctx);
  },

  async bookService(ctx, st) {
    const n = number(ctx.t);
    const s = n ? st.options[n - 1] : st.options.find((x) => ctx.t.includes(x.name.toLowerCase()));
    if (!s) return n ? { say: `Please reply with a number from 1 to ${st.options.length}.`, state: st } : null;
    return offerBook(ctx, s);
  },

  async bookTimes(ctx, st) {
    const n = number(ctx.t);
    if (n && st.offers[n - 1]) {
      const start = st.offers[n - 1];
      if (ctx.who.kind === 'client') return bookIt(ctx, st.service, start, ctx.who.name);
      return { say: 'Great choice! And what name should I put the appointment under?', state: { step: 'bookName', service: st.service, start } };
    }
    if (n) return { say: `Please reply with a number from 1 to ${st.offers.length}, or a day like "Saturday".`, state: st };
    if (/\bmore\b|other|next/.test(ctx.t)) return offerBook(ctx, st.service);
    if (/\b(mon|tue|wed|thu|fri|sat|sun)|tomorrow|today/.test(ctx.t)) return offerBook(ctx, st.service, daysAsked(ctx.t, ctx.tenant.timezone).from);
    return null;
  },

  async bookName(ctx, st) {
    const name = ctx.raw.replace(/^((it'?s|its|it is|my name is|name is|this is|i'?m)\s+)+/i, '').trim().slice(0, 120);
    if (name.length < 2 || /\?$/.test(name)) return { say: 'What name should I put the appointment under?', state: st };
    return bookIt(ctx, st.service, st.start, name);
  },
};

// ── what Karen sends on her own ──────────────────────────────────────────

/**
 * The text that goes with a message kind, in Karen's voice and short enough
 * for one or two texts. Shown in Marketing's message preview; replies to it
 * land with Karen, which is why it invites them. Kinds with no text return
 * null. Sent by sms-notify.js beside each email, to clients who agreed.
 */
export function smsText(kind, appt, tenant) {
  // The texts that really go out (sms-notify.js), so Marketing's preview
  // shows the message a client receives, not a description of it.
  return appointmentText(kind, appt, tenant);
}

