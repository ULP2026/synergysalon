/**
 * A no-show or a late cancel goes up for review, at the fee the guest agreed
 * to (card on file, Task 9).
 *
 *   - Every cancel and no-show path (the ticket's buttons, the guest's manage
 *     page, Karen by text, Karen in the app) writes one pending_review row in
 *     the same transaction as the status change, at the amount on the
 *     appointment's own policy snapshot, never today's setting.
 *   - A cancel in good time, a move however late, and a visit without a card
 *     write nothing; a visit without a card behaves exactly as before.
 *   - A no-show on a card visit can only be marked once the grace has run.
 *   - Undoing a no-show or reopening a cancel removes a fee still waiting
 *     for review; one anybody has acted on is left alone.
 *   - A visit with a fee cannot be deleted, and its Google copy is untouched.
 *
 * Driven through the real handlers with a stand-in Stripe (any call fails the
 * test), no email or text provider, and no model: Karen answers by her rules.
 * A ZZ stylist (zz-cof-f) and ZZCOF refs, removed before and after; the
 * salon's policy is put back.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { DateTime } from 'luxon';

import { takeTurnsWithCardFixtures } from './card-fixtures-lock.js';

import { createSession } from '../api/_lib/auth.js';
import { pool } from '../api/_lib/db.js';
import { ensureSchema } from '../api/_lib/ensure-schema.js';
import { agreedPolicy, flagFee, ticketPayment } from '../api/_lib/fees.js';
import { setGoogleReaderForTests } from '../api/_lib/google-busy.js';
import { setGooglePushForTests } from '../api/_lib/google-mirror.js';
import { confirm, propose } from '../api/_lib/karen-actions.js';
import { karenReply } from '../api/_lib/karen-sms.js';
import { setStripeTransport } from '../api/_lib/stripe.js';
import { tenantForUser } from '../api/_lib/tenant.js';
import appointmentRoute from '../api/appointment.js';
import ticketRoute from '../api/staff/_routes/appointment.js';

const skip = process.env.DATABASE_URL ? false : 'DATABASE_URL is not set';
takeTurnsWithCardFixtures();

const SLUG = 'zz-cof-f';
// What the guests in these tests agreed to: example values, tests only.
const POLICY = { on: true, feeCents: 2500, windowHours: 24, graceMin: 20, stylists: [SLUG], version: 1 };
const PM = 'pm_zz_cof_fee';
const CLIENT_PHONE = '8135550181';
const SENDERS = ['RESEND_API_KEY', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET', 'TOKEN_KEY', 'STRIPE_WEBHOOK_SECRET', 'ANTHROPIC_API_KEY'];

/** Clears every key that could reach a real provider, and puts them back. */
function quietEnv() {
  const saved = Object.fromEntries(SENDERS.map((k) => [k, process.env[k]]));
  for (const k of SENDERS) delete process.env[k];
  return () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  };
}

const noStripe = () => setStripeTransport(async (method, path) => { throw new Error(`unexpected Stripe call ${method} ${path}`); });

function callRoute(route, url, body, method = 'POST', cookie = '') {
  return new Promise((resolve) => {
    const out = {
      statusCode: 200, headers: {},
      status(c) { this.statusCode = c; return this; },
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; return this; },
      end(text) { resolve({ status: this.statusCode, body: text ? JSON.parse(text) : null }); },
    };
    route({ method, url, headers: { cookie, host: 'localhost', origin: 'http://localhost' }, body }, out);
  });
}

async function cleanup(db) {
  const zzStylists = `SELECT id FROM stylists WHERE slug = '${SLUG}'`;
  const zzAppts = `SELECT id FROM appointments WHERE ref LIKE 'ZZCOF%' OR stylist_id IN (${zzStylists})`;
  const zzUsers = "SELECT id FROM staff_users WHERE email LIKE 'zz-cof-f%'";
  // Fees first: they hold their appointment (ON DELETE RESTRICT).
  await db.query(`DELETE FROM fee_charges WHERE appointment_id IN (${zzAppts})`);
  await db.query(`DELETE FROM message_sends WHERE appointment_id IN (${zzAppts}) OR to_email LIKE 'zz-cof-f%'`);
  await db.query(`DELETE FROM scheduled_messages WHERE appointment_id IN (${zzAppts})`).catch(() => {});
  await db.query(`DELETE FROM client_texts WHERE contact_id IN (SELECT id FROM contacts WHERE email LIKE 'zz-cof-f%')`);
  await db.query(`DELETE FROM appointments WHERE id IN (${zzAppts})`);
  await db.query("DELETE FROM contacts WHERE email LIKE 'zz-cof-f%'");
  await db.query('DELETE FROM karen_threads WHERE phone = $1::text', [CLIENT_PHONE]);
  await db.query(`DELETE FROM karen_threads WHERE phone IN (SELECT 'desk:' || id FROM staff_users WHERE email LIKE 'zz-cof-f%')`);
  await db.query(`DELETE FROM stylist_hours WHERE stylist_id IN (${zzStylists})`);
  await db.query(`DELETE FROM stylist_services WHERE stylist_id IN (${zzStylists})`);
  await db.query(`DELETE FROM stylists WHERE id IN (${zzStylists})`);
  await db.query(`DELETE FROM staff_sessions WHERE user_id IN (${zzUsers})`);
  await db.query("DELETE FROM staff_users WHERE email LIKE 'zz-cof-f%'");
}

async function sessionFor(user) {
  const res = { headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; } };
  await createSession(res, user);
  return String(res.headers['set-cookie']).split(';')[0];
}

async function setup(db) {
  await ensureSchema();
  const { rows: [t] } = await db.query(
    `SELECT id, timezone, to_jsonb(tenants) -> 'noshow_policy' AS noshow_policy FROM tenants WHERE slug = 'synergy'`,
  );
  const { rows: [owner] } = await db.query(
    `INSERT INTO staff_users (tenant_id, email, password_hash, name, role, onboarded_at)
     VALUES ($1, 'zz-cof-f-owner@example.com', 'x', 'ZZ Cof F Owner', 'owner', now()) RETURNING *`, [t.id]);
  const { rows: [u] } = await db.query(
    `INSERT INTO staff_users (tenant_id, email, password_hash, name, role, onboarded_at, google_ics, phone)
     VALUES ($1, 'zz-cof-f@example.com', 'x', 'ZZ Cof F', 'stylist', now(), 'x', '8135550180') RETURNING *`, [t.id]);
  // The stylist is on commission at 60% (an example), so the fee row can be seen to keep it.
  const { rows: [s] } = await db.query(
    `INSERT INTO stylists (tenant_id, slug, name, staff_user_id, active, service_details, pay_type, stylist_pct, noshow_fee_cents)
     VALUES ($1, $2, 'ZZ Cof F', $3, true, '{"lunch": false}'::jsonb, 'commission', 60, 2500) RETURNING id`, [t.id, SLUG, u.id]);
  await db.query(
    `INSERT INTO stylist_services (stylist_id, service_id)
     SELECT $1, id FROM services WHERE tenant_id = $2 AND active ON CONFLICT DO NOTHING`, [s.id, t.id]);
  for (let d = 0; d <= 6; d += 1) {
    await db.query("INSERT INTO stylist_hours (stylist_id, weekday, starts_at, ends_at) VALUES ($1, $2, '07:00', '21:00')", [s.id, d]);
  }
  const { rows: [svc] } = await db.query(
    "SELECT id, duration_min FROM services WHERE tenant_id = $1 AND slug = 'womens-cut'", [t.id]);
  const { rows: [c] } = await db.query(
    `INSERT INTO contacts (tenant_id, name, email, phone, source, status)
     VALUES ($1, 'ZZ Cof F Client', 'zz-cof-f-client@example.com', $2, 'test', 'booked') RETURNING id`, [t.id, CLIENT_PHONE]);
  await db.query('UPDATE tenants SET noshow_policy = $2::jsonb WHERE id = $1::uuid', [t.id, JSON.stringify(POLICY)]);
  setGoogleReaderForTests(async () => []);
  return {
    t, owner, stylist: u, stylistId: s.id, svc, contactId: c.id,
    tenant: await tenantForUser(owner),
    ownerCookie: await sessionFor(owner),
    savedPolicy: t.noshow_policy,
  };
}

async function restore(db, f) {
  await db.query('UPDATE tenants SET noshow_policy = $2::jsonb WHERE id = $1::uuid',
    [f.t.id, f.savedPolicy ? JSON.stringify(f.savedPolicy) : null]);
}

let seq = 0;
// Short visits, so the ones a test keeps on the book (a no-show still holds
// its time) never overlap the next one it makes.
const VISIT_MIN = 10;
/** A booked visit `minutes` from now, with a saved card and the guest's agreement (unless card: false). */
async function visit(db, f, minutes, { card = true, policy = POLICY } = {}) {
  seq += 1;
  const ref = `ZZCOF${String(Date.now()).slice(-5)}${seq}`.slice(0, 12);
  const start = new Date(Date.now() + minutes * 60000).toISOString();
  const { rows: [a] } = await db.query(
    `INSERT INTO appointments (tenant_id, ref, stylist_id, service_id, contact_id, starts_at, duration_min,
                               buffer_min, during, guest_name, guest_email, guest_phone, manage_token,
                               card_pm_id, card_brand, card_last4, card_saved_at, consent_at, policy)
     VALUES ($1::uuid, $2::text, $3::uuid, $4::uuid, $5::uuid, $6::timestamptz, $7::int, 0,
             tstzrange($6::timestamptz, $6::timestamptz + make_interval(mins => $7::int), '[)'),
             'ZZ Cof F Client', 'zz-cof-f-client@example.com', $8::text, $9::text,
             $10::text, $11::text, $12::text, $13::timestamptz, $13::timestamptz, $14::jsonb)
     RETURNING *`,
    [f.t.id, ref, f.stylistId, f.svc.id, f.contactId, start, VISIT_MIN, CLIENT_PHONE, `tok-${ref}`,
      card ? PM : null, card ? 'visa' : null, card ? '4242' : null, card ? new Date().toISOString() : null,
      card && policy ? JSON.stringify({ ...policy, consent: 'zz consent' }) : null],
  );
  return a;
}

const feesOf = async (db, id) => (await db.query('SELECT * FROM fee_charges WHERE appointment_id = $1::uuid', [id])).rows;
const statusOf = async (db, id) => (await db.query('SELECT status FROM appointments WHERE id = $1::uuid', [id])).rows[0]?.status;
const act = (f, ref, action, extra = {}) => callRoute(ticketRoute, '/api/staff/appointment', { ref, action, ...extra }, 'POST', f.ownerCookie);
const guest = (a, method, extra = '', body = null) => callRoute(appointmentRoute,
  `/api/appointment?salon=synergy&ref=${a.ref}&t=${encodeURIComponent(a.manage_token)}${extra}`, body, method);
const atDay = (f, days, hour) => DateTime.now().setZone(f.t.timezone).plus({ days })
  .set({ hour, minute: 0, second: 0, millisecond: 0 });

/** Runs one test body with the fixtures, the quiet providers and the stand-in Stripe, and always cleans up. */
async function withFixtures(body) {
  const db = pool();
  await cleanup(db);
  const restoreEnv = quietEnv();
  const f = await setup(db);
  try {
    noStripe();
    await body(db, f);
  } finally {
    setStripeTransport(null);
    setGooglePushForTests(null);
    setGoogleReaderForTests(null);
    restoreEnv();
    await restore(db, f);
    await cleanup(db);
  }
}

test('the agreed policy is the snapshot on a visit with a card, and the ticket says what it holds', () => {
  assert.equal(agreedPolicy({ card_pm_id: null, policy: POLICY }), null, 'no card, no agreement');
  assert.equal(agreedPolicy({ card_pm_id: PM, policy: null }), null, 'no snapshot, no agreement');
  assert.equal(agreedPolicy({ card_pm_id: PM, policy: { ...POLICY, feeCents: null } }), null, 'no fee, nothing to flag');
  assert.equal(agreedPolicy({ card_pm_id: PM, policy: { ...POLICY, on: false } }).feeCents, 2500,
    'switching the policy off later does not undo what was agreed');

  assert.deepEqual(ticketPayment({}, null), { status: 'not_tracked', card: null, fee: null });
  const at = new Date('2026-11-25T09:00:00Z');
  const held = { status: 'booked', hold_until: '2026-11-25T10:00:00Z' };
  assert.deepEqual(ticketPayment(held, null, at), { status: 'awaiting_card', card: null, fee: null });
  // Only while the visit is booked and its hold is still live.
  assert.equal(ticketPayment(held, null, new Date('2026-11-25T10:00:01Z')).status, 'not_tracked', 'a hold that ran out');
  assert.equal(ticketPayment({ ...held, status: 'cancelled' }, null, at).status, 'not_tracked', 'a released visit');
  assert.equal(ticketPayment({ status: 'booked', policy: POLICY }, null, at).status, 'not_tracked', 'a policy alone is no hold');
  const withCard = { card_pm_id: PM, card_brand: 'visa', card_last4: '4242', policy: POLICY };
  assert.deepEqual(ticketPayment(withCard, null), { status: 'card_saved', card: { brand: 'visa', last4: '4242' }, fee: null });
  const fee = (status) => ticketPayment(withCard, { id: 'f1', kind: 'no_show', amount_cents: 2500, status, error: null }).status;
  assert.equal(fee('pending_review'), 'fee_pending');
  assert.equal(fee('charging'), 'fee_pending');
  assert.equal(fee('waived'), 'fee_waived');
  assert.equal(fee('succeeded'), 'fee_paid');
  assert.equal(fee('failed'), 'fee_failed');
  assert.equal(fee('requires_action'), 'fee_failed');
  assert.equal(fee('refunded'), 'fee_refunded');
  assert.equal(JSON.stringify(ticketPayment(withCard, null)).includes(PM), false, 'never the card id');
});

test('the desk: a no-show after the grace goes to review at the snapshot fee; before it is refused', { skip }, async () => {
  await withFixtures(async (db, f) => {
    const late = await visit(db, f, -25);
    const r = await act(f, late.ref, 'no_show');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.status, 'no_show');
    const [fee] = await feesOf(db, late.id);
    assert.equal(fee.status, 'pending_review');
    assert.equal(fee.kind, 'no_show');
    assert.equal(fee.amount_cents, 2500);
    assert.equal(fee.flagged_via, 'staff');
    assert.equal(fee.flagged_by, f.owner.id);
    assert.equal(fee.stylist_id, f.stylistId);
    assert.deepEqual(fee.arrangement, { payType: 'commission', stylistPct: 60 }, 'the arrangement as it is now');

    // Pressed again: still one fee.
    assert.equal((await act(f, late.ref, 'no_show')).status, 200);
    assert.equal((await feesOf(db, late.id)).length, 1);

    // The ticket says so, with the card as brand and last 4.
    const tk = await callRoute(ticketRoute, `/api/staff/appointment?ref=${late.ref}`, null, 'GET', f.ownerCookie);
    assert.equal(tk.status, 200);
    assert.deepEqual(tk.body.payment, {
      status: 'fee_pending',
      card: { brand: 'visa', last4: '4242' },
      fee: { id: fee.id, kind: 'no_show', amountCents: 2500, status: 'pending_review', error: null },
    });
    assert.equal(JSON.stringify(tk.body).includes(PM), false);

    const early = await visit(db, f, -10);
    const no = await act(f, early.ref, 'no_show');
    assert.equal(no.status, 409);
    assert.equal(no.body.error, 'A no-show can be marked 20 minutes after the start.');
    assert.equal(await statusOf(db, early.id), 'booked', 'nothing changed');
    assert.equal((await feesOf(db, early.id)).length, 0);
  });
});

test('the desk: a cancel inside the window goes to review, one in good time and a move do not', { skip }, async () => {
  await withFixtures(async (db, f) => {
    const late = await visit(db, f, 120);
    const r = await act(f, late.ref, 'cancel');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const [fee] = await feesOf(db, late.id);
    assert.equal(fee.kind, 'late_cancel');
    assert.equal(fee.status, 'pending_review');
    assert.equal(fee.amount_cents, 2500);
    assert.equal(fee.flagged_via, 'staff');

    const inTime = await visit(db, f, 30 * 60);
    assert.equal((await act(f, inTime.ref, 'cancel')).status, 200);
    assert.equal(await statusOf(db, inTime.id), 'cancelled');
    assert.equal((await feesOf(db, inTime.id)).length, 0, 'thirty hours ahead is in good time');

    // A late reschedule is not a late cancel: the desk's move (the drag and
    // the Move window both send this) writes nothing.
    const moving = await visit(db, f, 125);
    const m = await act(f, moving.ref, 'move', { start: atDay(f, 2, 10).toISO(), notify: false });
    assert.equal(m.status, 200, JSON.stringify(m.body));
    assert.equal(m.body.moved, true);
    assert.equal((await feesOf(db, moving.id)).length, 0);
  });
});

test('the guest: a late cancel needs late=ok and then goes to review; their move never does', { skip }, async () => {
  await withFixtures(async (db, f) => {
    const a = await visit(db, f, 180);
    const asked = await guest(a, 'DELETE');
    assert.equal(asked.status, 409);
    assert.equal(asked.body.code, 'LATE_CANCEL');
    assert.equal(await statusOf(db, a.id), 'booked');
    assert.equal((await feesOf(db, a.id)).length, 0, 'nothing flagged while the guest is still deciding');

    const done = await guest(a, 'DELETE', '&late=ok');
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(await statusOf(db, a.id), 'cancelled');
    const [fee] = await feesOf(db, a.id);
    assert.equal(fee.kind, 'late_cancel');
    assert.equal(fee.flagged_via, 'guest');
    assert.equal(fee.flagged_by, null);
    assert.equal(fee.amount_cents, 2500);

    const b = await visit(db, f, 170);
    const moved = await guest(b, 'PATCH', '', { start: atDay(f, 3, 11).toISO() });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.equal((await feesOf(db, b.id)).length, 0, 'the guest moving late owes nothing');
  });
});

test('the guest: only a visit still booked can be moved or cancelled from their link (2026-12-16)', { skip }, async () => {
  await withFixtures(async (db, f) => {
    const row = async (a) => (await db.query(
      'SELECT status, starts_at, cancelled_at, updated_at FROM appointments WHERE id = $1::uuid', [a.id])).rows[0];
    const times = `&from=${atDay(f, 3, 11).toISODate()}&to=${atDay(f, 3, 11).toISODate()}`;
    // Marked before its time came, so it has not started yet.
    for (const action of ['no_show', 'complete']) {
      const a = await visit(db, f, 180, { card: false });
      assert.equal((await act(f, a.ref, action)).status, 200, action);
      const before = await row(a);

      const moved = await guest(a, 'PATCH', '', { start: atDay(f, 3, 11).toISO() });
      assert.equal(moved.status, 409, `${action}, move: ${JSON.stringify(moved.body)}`);
      assert.equal(moved.body.code, 'NOT_BOOKED');
      for (const extra of ['', '&late=ok']) {
        const gone = await guest(a, 'DELETE', extra);
        assert.equal(gone.status, 409, `${action}, cancel${extra}: ${JSON.stringify(gone.body)}`);
        assert.equal(gone.body.code, 'NOT_BOOKED');
      }
      assert.deepEqual(await row(a), before, `${action}: the visit is exactly as the salon marked it`);

      const page = await guest(a, 'GET', times);
      assert.equal(page.status, 200, 'it can still be looked at');
      assert.equal(page.body.days, undefined, 'and no times to move to are offered');
      await db.query('DELETE FROM appointments WHERE id = $1::uuid', [a.id]);
    }

    // Still booked, checked in or not: as before.
    const b = await visit(db, f, 180, { card: false });
    assert.ok((await guest(b, 'GET', times)).body.days.length, 'a booked visit is offered times');
    assert.equal((await guest(b, 'PATCH', '', { start: atDay(f, 3, 11).toISO() })).status, 200);
    assert.equal((await guest(b, 'DELETE')).status, 200);
    const again = await guest(b, 'DELETE');
    assert.equal(again.status, 409);
    assert.match(again.body.error, /already been cancelled/);
  });
});

test('the desk: check in and undo are for a booked visit only, so a done or No Show visit keeps its time (2026-12-16)', { skip }, async () => {
  await withFixtures(async (db, f) => {
    const row = async (a) => (await db.query(
      'SELECT status, checked_in_at, updated_at FROM appointments WHERE id = $1::uuid', [a.id])).rows[0];
    for (const action of ['no_show', 'complete', 'cancel']) {
      const a = await visit(db, f, -50, { card: false });
      assert.equal((await act(f, a.ref, action)).status, 200, action);
      const before = await row(a);
      for (const press of ['check_in', 'undo_check_in']) {
        const r = await act(f, a.ref, press);
        assert.equal(r.status, 409, `${press} after ${action}: ${JSON.stringify(r.body)}`);
        assert.equal(r.body.code, 'NOT_BOOKED');
      }
      assert.deepEqual(await row(a), before, action);
      await db.query('DELETE FROM appointments WHERE id = $1::uuid', [a.id]);
    }
    const b = await visit(db, f, -50, { card: false });
    assert.equal((await act(f, b.ref, 'check_in')).status, 200);
    assert.ok((await row(b)).checked_in_at);
    assert.equal((await act(f, b.ref, 'undo_check_in')).status, 200);
    assert.equal((await row(b)).checked_in_at, null);
  });
});

test('Karen by text: a late cancel the client confirms goes to review, flagged by Karen', { skip }, async () => {
  await withFixtures(async (db, f) => {
    const a = await visit(db, f, 180);
    const ask = await karenReply(f.tenant, CLIENT_PHONE, 'cancel my appointment', db, { ai: null });
    assert.match(ask, /Cancel your/);
    const done = await karenReply(f.tenant, CLIENT_PHONE, 'YES', db, { ai: null });
    assert.match(done, /is cancelled/);
    assert.equal(await statusOf(db, a.id), 'cancelled');
    const [fee] = await feesOf(db, a.id);
    assert.equal(fee.kind, 'late_cancel');
    assert.equal(fee.flagged_via, 'karen');
    assert.equal(fee.flagged_by, null, 'the client, not a team member');
    assert.equal(fee.amount_cents, 2500);
  });
});

test('Karen in the app: a no-show she carries out goes to review through the same action', { skip }, async () => {
  await withFixtures(async (db, f) => {
    const a = await visit(db, f, -30);
    const ctx = { tenant: f.tenant, user: f.owner };
    const p = await propose(ctx, { type: 'appointment', action: 'no_show', refs: [a.ref] });
    assert.ok(p.proposal, JSON.stringify(p));
    const out = await confirm(ctx, p.proposal.id);
    assert.equal(out.done, true, JSON.stringify(out));
    const [fee] = await feesOf(db, a.id);
    assert.equal(fee.kind, 'no_show');
    assert.equal(fee.flagged_via, 'karen');
    assert.equal(fee.flagged_by, f.owner.id, 'for the person who confirmed it');
  });
});

test('the policy changed after booking: the fee is still the one the guest agreed to', { skip }, async () => {
  await withFixtures(async (db, f) => {
    const a = await visit(db, f, -40);
    await db.query('UPDATE tenants SET noshow_policy = $2::jsonb WHERE id = $1::uuid',
      [f.t.id, JSON.stringify({ ...POLICY, feeCents: 9900, graceMin: 60, version: 2 })]);
    const r = await act(f, a.ref, 'no_show');
    assert.equal(r.status, 200, 'the grace agreed (20 min) applies, not the new 60');
    const [fee] = await feesOf(db, a.id);
    assert.equal(fee.amount_cents, 2500);

    // And with the policy switched off since, a late cancel is still owed.
    await db.query("UPDATE tenants SET noshow_policy = jsonb_set(noshow_policy, '{on}', 'false') WHERE id = $1::uuid", [f.t.id]);
    const b = await visit(db, f, 60);
    assert.equal((await act(f, b.ref, 'cancel')).status, 200);
    assert.equal((await feesOf(db, b.id))[0].amount_cents, 2500);
  });
});

test('no card on the visit: no fee, and no-shows and cancels behave as they always did', { skip }, async () => {
  await withFixtures(async (db, f) => {
    const a = await visit(db, f, -5, { card: false });
    const r = await act(f, a.ref, 'no_show');
    assert.equal(r.status, 200, 'no grace rule without a card');
    assert.equal((await feesOf(db, a.id)).length, 0);
    const b = await visit(db, f, 60, { card: false });
    assert.equal((await act(f, b.ref, 'cancel')).status, 200);
    assert.equal((await feesOf(db, b.id)).length, 0);
    const c = await visit(db, f, 90, { card: false });
    assert.equal((await guest(c, 'DELETE')).status, 200, 'the guest cancels without being asked');
    assert.equal((await feesOf(db, c.id)).length, 0);
    const tk = await callRoute(ticketRoute, `/api/staff/appointment?ref=${b.ref}`, null, 'GET', f.ownerCookie);
    assert.deepEqual(tk.body.payment, { status: 'not_tracked', card: null, fee: null });

    // A card with no snapshot (saved while the policy was off) has nothing agreed either.
    const d = await visit(db, f, -30, { policy: null });
    assert.equal((await act(f, d.ref, 'no_show')).status, 200);
    assert.equal((await feesOf(db, d.id)).length, 0);
  });
});

test('undone: Done after a no-show and Reopen after a cancel remove a fee still pending; an acted-on one stays', { skip }, async () => {
  await withFixtures(async (db, f) => {
    const a = await visit(db, f, -30);
    await act(f, a.ref, 'no_show');
    assert.equal((await feesOf(db, a.id)).length, 1);
    assert.equal((await act(f, a.ref, 'complete')).status, 200);
    assert.equal((await feesOf(db, a.id)).length, 0, 'they came after all: nothing owed');

    const b = await visit(db, f, 120);
    await act(f, b.ref, 'cancel');
    assert.equal((await feesOf(db, b.id)).length, 1);
    assert.equal((await act(f, b.ref, 'reopen')).status, 200);
    assert.equal((await feesOf(db, b.id)).length, 0);
    // The visit can now be flagged again for what really happens.
    await act(f, b.ref, 'cancel');
    assert.equal((await feesOf(db, b.id)).length, 1, 'a later late cancel is flagged afresh');

    for (const status of ['charging', 'succeeded', 'failed', 'refunded', 'waived']) {
      await db.query('UPDATE fee_charges SET status = $2::text, attempts = 1 WHERE appointment_id = $1::uuid', [b.id, status]);
      if (await statusOf(db, b.id) === 'cancelled') assert.equal((await act(f, b.ref, 'reopen')).status, 200);
      else assert.equal((await act(f, b.ref, 'complete')).status, 200);
      const [kept] = await feesOf(db, b.id);
      assert.equal(kept?.status, status, `a ${status} fee is never touched`);
    }
  });
});

test('only a visit still waiting for its guest owes a fee: relabelling anything else goes through and flags nothing', { skip }, async () => {
  await withFixtures(async (db, f) => {
    const expectNoFee = async (a, action, why) => {
      const r = await act(f, a.ref, action);
      assert.equal(r.status, 200, `${why}: ${JSON.stringify(r.body)}`);
      assert.equal((await feesOf(db, a.id)).length, 0, why);
    };

    // Cancelled after the start: the desk tidying up, not a late cancel (and
    // no way round the early no-show rule).
    await expectNoFee(await visit(db, f, -5), 'cancel', 'a cancel after the start');

    const doneAhead = await visit(db, f, 120);
    assert.equal((await act(f, doneAhead.ref, 'complete')).status, 200);
    await expectNoFee(doneAhead, 'cancel', 'a cancel on a completed visit');

    const donePast = await visit(db, f, -30);
    assert.equal((await act(f, donePast.ref, 'complete')).status, 200);
    await expectNoFee(donePast, 'no_show', 'a no-show on a completed visit');

    const inTime = await visit(db, f, 30 * 60);
    await expectNoFee(inTime, 'cancel', 'a cancel in good time');
    await expectNoFee(inTime, 'no_show', 'a no-show on a visit cancelled in good time');

    const arrived = await visit(db, f, -50);
    assert.equal((await act(f, arrived.ref, 'check_in')).status, 200);
    await expectNoFee(arrived, 'no_show', 'a no-show on a checked-in visit');

    // Checked in ten minutes after the start: relabelling is allowed as
    // before, without the grace rule, since no fee is at stake.
    const early = await visit(db, f, -15);
    assert.equal((await act(f, early.ref, 'check_in')).status, 200);
    await expectNoFee(early, 'no_show', 'a checked-in visit inside the grace');
  });
});

test('a visit with a fee cannot be deleted, and its Google copy stays', { skip }, async () => {
  await withFixtures(async (db, f) => {
    const a = await visit(db, f, -30);
    await act(f, a.ref, 'no_show');
    await db.query(
      "INSERT INTO google_events (appointment_id, staff_user_id, event_id) VALUES ($1::uuid, $2::uuid, 'zz-cof-f-event')",
      [a.id, f.stylist.id]);
    const pushed = [];
    setGooglePushForTests(async (...args) => { pushed.push(args); return { id: 'zz' }; });

    const r = await act(f, a.ref, 'delete');
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.error, 'This visit has a no-show fee on it; waive or settle it first');
    assert.equal(pushed.length, 0, 'Google was not asked to remove the copy');
    const { rows: copies } = await db.query('SELECT 1 FROM google_events WHERE appointment_id = $1::uuid', [a.id]);
    assert.equal(copies.length, 1, 'the copy is still recorded');
    assert.equal(await statusOf(db, a.id), 'no_show', 'the visit is still there');

    // Without a fee it deletes as before.
    const b = await visit(db, f, 300, { card: false });
    assert.equal((await act(f, b.ref, 'delete')).status, 200);
    assert.equal(await statusOf(db, b.id), undefined);
  });
});

test('flagFee writes nothing for a cancel in good time, and runs inside the caller\'s transaction', { skip }, async () => {
  await withFixtures(async (db, f) => {
    const a = await visit(db, f, 120);
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      assert.equal(await flagFee(client, f.tenant, a, 'late_cancel', { via: 'staff', now: new Date(Date.now() - 2 * 86400000) }), null,
        'two days earlier it was in good time');
      const fee = await flagFee(client, f.tenant, a, 'late_cancel', { via: 'staff' });
      assert.equal(fee.amount_cents, 2500);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
    assert.equal((await feesOf(db, a.id)).length, 0, 'rolled back with the caller');
  });
});
