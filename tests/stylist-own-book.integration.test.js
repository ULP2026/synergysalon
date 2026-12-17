/**
 * A client who visits two stylists, seen by one of them (Luis, 2026-12-16:
 * only the salon's device sees every book, each stylist only their own).
 * The calendar is cut to her chair (diary-see-all.integration.test.js); this
 * is everywhere else the same client turns up: the ticket's and the card's
 * Next appt, the Clients list, the profile and its Activity, one email
 * opened by its address, and what Karen reads for her. The owner still sees
 * both stylists' visits.
 *
 * Commits ZZ rows (sessions need a real user), and removes them after.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { DateTime } from 'luxon';

import { createSession } from '../api/_lib/auth.js';
import { pool } from '../api/_lib/db.js';
import { deskReply } from '../api/_lib/karen-desk.js';
import { tenantForUser } from '../api/_lib/tenant.js';
import appointment from '../api/staff/_routes/appointment.js';
import business from '../api/staff/_routes/business.js';
import contacts from '../api/staff/_routes/contacts.js';
import diary from '../api/staff/_routes/diary.js';

const skip = process.env.DATABASE_URL ? false : 'DATABASE_URL is not set';

async function call(route, cookie, method, path, body) {
  return new Promise((resolve) => {
    const out = {
      statusCode: 200, headers: {},
      status(c) { this.statusCode = c; return this; },
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; return this; },
      end(text) { resolve({ status: this.statusCode, body: text ? JSON.parse(text) : null }); },
    };
    route({ method, url: path, headers: { cookie, host: 'localhost' }, body }, out);
  });
}

async function sessionFor(user) {
  const res = { headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; } };
  await createSession(res, user);
  return String(res.headers['set-cookie']).split(';')[0];
}

async function cleanup(db) {
  await db.query("DELETE FROM message_sends WHERE to_email LIKE 'zz-ow-%'");
  await db.query("DELETE FROM appointments WHERE ref LIKE 'ZZOW%'");
  await db.query("DELETE FROM contacts WHERE name LIKE 'ZZ OW %'");
  await db.query("UPDATE stylists SET staff_user_id = NULL WHERE staff_user_id IN (SELECT id FROM staff_users WHERE email LIKE 'zz-ow-%')");
  await db.query("DELETE FROM stylists WHERE slug LIKE 'zz-ow-%'");
  await db.query("DELETE FROM staff_sessions WHERE user_id IN (SELECT id FROM staff_users WHERE email LIKE 'zz-ow-%')");
  await db.query("DELETE FROM staff_users WHERE email LIKE 'zz-ow-%'");
}

/** Karen's read-only tools run for one person, one after another, with no model. */
async function karenReads(tenant, user, steps) {
  const seen = [];
  const client = {
    messages: {
      async create(params) {
        const last = params.messages.at(-1);
        const block = Array.isArray(last.content) ? last.content.find((b) => b.type === 'tool_result') : null;
        if (block) seen.push(JSON.parse(block.content));
        const step = steps[seen.length];
        return step
          ? { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: `t${seen.length}`, name: step[0], input: step[1] }] }
          : { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done.' }] };
      },
    },
  };
  await deskReply({ tenant, user, messages: [{ role: 'user', content: 'ZZ' }] }, client);
  return seen;
}

test("a client shared with another stylist shows a stylist only her own visits", { skip }, async () => {
  const db = pool();
  await cleanup(db);
  try {
    const { rows: [t] } = await db.query("SELECT id, timezone FROM tenants WHERE slug = 'synergy'");
    const add = async (email, name, role) => (await db.query(
      `INSERT INTO staff_users (tenant_id, email, password_hash, name, role, onboarded_at)
       VALUES ($1, $2, 'x', $3, $4, now()) RETURNING *`, [t.id, email, name, role],
    )).rows[0];
    const owner = await add('zz-ow-owner@example.com', 'ZZ OW Owner', 'owner');
    const nina = await add('zz-ow-nina@example.com', 'ZZ OW Nina', 'stylist');
    const other = await add('zz-ow-other@example.com', 'ZZ OW Other', 'stylist');
    const chair = async (slug, name, userId) => (await db.query(
      `INSERT INTO stylists (tenant_id, slug, name, active, staff_user_id) VALUES ($1, $2, $3, true, $4) RETURNING id`,
      [t.id, slug, name, userId],
    )).rows[0].id;
    const ninaChair = await chair('zz-ow-nina', 'ZZ OW Nina', nina.id);
    const otherChair = await chair('zz-ow-other', 'ZZ OW Other', other.id);
    await db.query(
      "UPDATE staff_users SET google_ics = 'https://calendar.google.com/calendar/ical/x/private-a/basic.ics' WHERE id = ANY($1::uuid[])",
      [[nina.id, other.id]],
    );
    const now = DateTime.now().setZone(t.timezone).startOf('day').set({ hour: 10 });
    const { rows: [svc] } = await db.query('SELECT id FROM services WHERE tenant_id = $1 ORDER BY sort_order LIMIT 1', [t.id]);
    const client = async (name, lastVisit = null) => (await db.query(
      `INSERT INTO contacts (tenant_id, name, email, phone, last_visit_at)
       VALUES ($1, $2, 'zz-ow-client@example.com', '8135550199', $3) RETURNING id`, [t.id, name, lastVisit],
    )).rows[0].id;
    const book = async (ref, stylistId, contactId, at, status) => (await db.query(
      `INSERT INTO appointments (tenant_id, ref, stylist_id, service_id, contact_id, starts_at, duration_min, buffer_min,
                                 during, guest_name, guest_email, guest_phone, manage_token, channel, price_cents, status)
       VALUES ($1, $2, $3, $4, $5, $6::timestamptz, 60, 0, tstzrange($6::timestamptz, $6::timestamptz + interval '60 minutes'),
               'ZZ OW Shared', 'zz-ow-client@example.com', '8135550199', $7, 'staff', 7700, $8) RETURNING id`,
      [t.id, ref, stylistId, svc.id, contactId, at.toISO(), `tok-${ref}`, status],
    )).rows[0].id;

    // With the other stylist: the newest past visit, the soonest one ahead, and the last one.
    const shared = await client('ZZ OW Shared', now.minus({ days: 3 }).toISO());
    const minePast = now.minus({ days: 30 });
    const mineNext = now.plus({ days: 5 });
    await book('ZZOW1', ninaChair, shared, minePast, 'completed');
    const mineId = await book('ZZOW2', ninaChair, shared, mineNext, 'booked');
    await book('ZZOW3', otherChair, shared, now.minus({ days: 3 }), 'completed');
    const theirsId = await book('ZZOW4', otherChair, shared, now.plus({ days: 2 }), 'booked');
    await book('ZZOW5', otherChair, shared, now.plus({ days: 9 }), 'booked');

    const sent = async (apptId, subject) => (await db.query(
      `INSERT INTO message_sends (tenant_id, kind, appointment_id, contact_id, to_name, to_email, subject)
       VALUES ($1, 'confirmation', $2, $3, 'ZZ OW Shared', 'zz-ow-client@example.com', $4) RETURNING id`,
      [t.id, apptId, shared, subject],
    )).rows[0].id;
    const myMail = await sent(mineId, 'ZZ OW mine');
    const theirMail = await sent(theirsId, 'ZZ OW theirs');
    const text = (kind, body) => db.query(
      "INSERT INTO client_texts (tenant_id, contact_id, direction, kind, body) VALUES ($1, $2, 'out', $3, $4)", [t.id, shared, kind, body],
    );
    await text('confirmation', 'ZZ OW text about a visit');
    await text('direct', 'ZZ OW hello from the team');
    const change = (by, field, oldV, newV) => db.query(
      'INSERT INTO contact_changes (tenant_id, contact_id, changed_by, field, old_value, new_value) VALUES ($1, $2, $3, $4, $5, $6)',
      [t.id, shared, by, field, oldV, newV],
    );
    await change(other.id, 'visit_price', 'Gloss $30', 'Gloss $41');
    await change(other.id, 'visit_paid', null, 'ZZ OW paid $41.00');
    await change(nina.id, 'visit_price', 'Cut $50', 'Cut $52');
    await change(owner.id, 'phone', '8135550100', '8135550199');
    // One of her own clients, nobody else's: everything is hers to see.
    const own = await client('ZZ OW Own', now.minus({ days: 200 }).toISO());
    await book('ZZOW6', ninaChair, own, now.plus({ days: 6 }), 'booked');
    await db.query(
      "INSERT INTO contact_changes (tenant_id, contact_id, changed_by, field, old_value, new_value) VALUES ($1, $2, $3, 'visit_price', 'Cut $60', 'Cut $63')",
      [t.id, own, owner.id]);

    const n = await sessionFor(nina);
    const o = await sessionFor(owner);
    const same = (a, b, what) => assert.equal(a && new Date(a).getTime(), b && b.toMillis(), what);

    // ── the ticket and the day's card ──
    const ticket = await call(appointment, n, 'GET', '/api/staff/appointment?ref=ZZOW1');
    assert.equal(ticket.status, 200);
    same(ticket.body.nextStartsAt, mineNext, 'Next appt is her own next one');
    const last = await call(appointment, n, 'GET', '/api/staff/appointment?ref=ZZOW2');
    assert.equal(last.body.nextStartsAt, null, 'nothing after it in her own book');
    const priced = await call(appointment, n, 'POST', '/api/staff/appointment', { ref: 'ZZOW2', action: 'note', note: 'ZZ note', was: '' });
    assert.equal(priced.status, 200);
    assert.equal(priced.body.nextStartsAt, null, 'nor on the ticket a save sends back');
    const day = await call(diary, n, 'GET', `/api/staff/diary?date=${mineNext.toISODate()}`);
    assert.equal(day.body.appointments.find((a) => a.ref === 'ZZOW2').nextStartsAt, null);
    const oTicket = await call(appointment, o, 'GET', '/api/staff/appointment?ref=ZZOW1');
    same(oTicket.body.nextStartsAt, now.plus({ days: 2 }), 'the owner sees the next with anyone');

    // ── the Clients list ──
    const row = async (cookie, qs = '') => (await call(contacts, cookie, 'GET', `/api/staff/contacts?q=ZZ%20OW${qs}`)).body.contacts;
    const mine = (await row(n)).find((c) => c.id === shared);
    assert.equal(mine.visits, 2);
    same(mine.nextVisit, mineNext, 'her own next visit');
    same(mine.lastVisitAt, minePast, 'her own last visit');
    assert.equal(mine.stylist.slug, 'zz-ow-nina');
    const ownRow = (await row(n)).find((c) => c.id === own);
    same(ownRow.lastVisitAt, now.minus({ days: 200 }), "a client nobody else sees keeps the record's own last visit");
    const all = (await row(o)).find((c) => c.id === shared);
    assert.equal(all.visits, 5);
    same(all.nextVisit, now.plus({ days: 2 }));
    assert.equal(all.stylist.slug, 'zz-ow-other');

    // ── the profile ──
    const detail = await call(contacts, n, 'GET', `/api/staff/contacts?id=${shared}`);
    assert.equal(detail.status, 200);
    same(detail.body.contact.lastVisitAt, minePast);
    const act = JSON.stringify(detail.body);
    assert.ok(!act.includes('ZZ OW theirs') && !act.includes(theirMail), "not the other visit's email");
    assert.ok(act.includes('ZZ OW mine'), "her own visit's email");
    assert.ok(!act.includes('Gloss $41') && !act.includes('paid $41.00'), "not the other stylist's prices or pay");
    assert.ok(act.includes('Cut $52'), 'her own price change');
    assert.ok(act.includes('8135550100') || act.includes('555-0100'), "a change to the client's own details stays");
    assert.ok(!act.includes('ZZ OW text about a visit'), 'an automatic text names no visit, so it is left out');
    assert.ok(act.includes('ZZ OW hello from the team'));
    assert.ok(!act.includes('ZZ OW Other'), 'nothing names the other stylist');
    const ownDetail = JSON.stringify((await call(contacts, n, 'GET', `/api/staff/contacts?id=${own}`)).body);
    assert.ok(ownDetail.includes('Cut $63'), "the owner's price change on a visit of hers");
    const full = JSON.stringify((await call(contacts, o, 'GET', `/api/staff/contacts?id=${shared}`)).body);
    for (const what of ['ZZ OW theirs', 'ZZ OW mine', 'Gloss $41', 'paid $41.00', 'ZZ OW text about a visit', 'ZZ OW Other']) {
      assert.ok(full.includes(what), `the owner sees ${what}`);
    }

    // ── one email by its address ──
    assert.equal((await call(business, n, 'GET', `/api/staff/business?sent=${myMail}`)).status, 200);
    assert.equal((await call(business, n, 'GET', `/api/staff/business?sent=${theirMail}`)).status, 404);
    assert.equal((await call(business, o, 'GET', `/api/staff/business?sent=${theirMail}`)).status, 200);

    // ── Karen ──
    const tenant = await tenantForUser(nina);
    const steps = [['find_clients', { search: 'ZZ OW Shared' }], ['client_history', { client_id: shared }], ['emails_sent', { client_id: shared }]];
    const [found, history, emails] = await karenReads(tenant, nina, steps);
    assert.equal(found.clients[0].visits, 1);
    assert.equal(found.clients[0].stylist, 'ZZ OW Nina');
    assert.ok(found.clients[0].next_visit.includes(mineNext.toFormat('LLL d, yyyy')));
    assert.ok(!JSON.stringify(history).includes('ZZ OW Other') && !JSON.stringify(history).includes('$41'));
    assert.deepEqual(emails.emails.map((m) => m.subject), ['ZZ OW mine']);
    const [oFound, , oEmails] = await karenReads(tenant, owner, steps);
    assert.equal(oFound.clients[0].stylist, 'ZZ OW Other');
    assert.equal(oEmails.count, 2);
  } finally {
    await cleanup(db);
  }
});
