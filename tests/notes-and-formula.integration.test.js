/**
 * Notes that can be edited, and the client's formula (Sydaria, 2026-12-15:
 * 'make "notes" available to edit from wherever (maybe add pencil just like
 * next to services). Also add a formula button to access note of client
 * formula').
 *
 * The visit's note, the client's notes and the client's color formula are
 * each saved whole, through the real handlers, by whoever can open them.
 * Two people editing at once never silently undo each other, the lines the
 * app itself keeps in a visit's note survive, each change is on the client's
 * Admin activity, and none of it reaches the client.
 *
 * Commits ZZ rows (sessions need a real user), and removes them after.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { DateTime } from 'luxon';

import guestPage from '../api/appointment.js';
import { createSession } from '../api/_lib/auth.js';
import { pool } from '../api/_lib/db.js';
import { ensureSchema } from '../api/_lib/ensure-schema.js';
import appointment from '../api/staff/_routes/appointment.js';
import contacts from '../api/staff/_routes/contacts.js';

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
  await db.query("DELETE FROM appointments WHERE ref LIKE 'ZZNF%'");
  await db.query("DELETE FROM contacts WHERE name LIKE 'ZZ NF %'");
  await db.query("DELETE FROM stylists WHERE slug LIKE 'zz-nf-%'");
  await db.query("DELETE FROM staff_sessions WHERE user_id IN (SELECT id FROM staff_users WHERE email LIKE 'zz-nf-%')");
  await db.query("DELETE FROM staff_users WHERE email LIKE 'zz-nf-%'");
}

async function setup(db) {
  await ensureSchema();
  await cleanup(db);
  const { rows: [t] } = await db.query("SELECT id, timezone FROM tenants WHERE slug = 'synergy'");
  const add = async (email, name) => (await db.query(
    `INSERT INTO staff_users (tenant_id, email, password_hash, name, role, onboarded_at)
     VALUES ($1, $2, 'x', $3, 'stylist', now()) RETURNING *`, [t.id, email, name],
  )).rows[0];
  const nina = await add('zz-nf-nina@example.com', 'ZZ NF Nina');
  const other = await add('zz-nf-other@example.com', 'ZZ NF Other');
  const chair = async (slug, user) => (await db.query(
    'INSERT INTO stylists (tenant_id, slug, name, active, staff_user_id) VALUES ($1, $2, $3, true, $4) RETURNING id',
    [t.id, slug, user.name, user.id],
  )).rows[0].id;
  const ninaChair = await chair('zz-nf-nina', nina);
  await chair('zz-nf-other', other);
  const { rows: [c] } = await db.query(
    "INSERT INTO contacts (tenant_id, name, email, phone, notes) VALUES ($1, 'ZZ NF Client', 'zz-nf@example.com', '8135550177', 'Likes tea') RETURNING id",
    [t.id],
  );
  const { rows: [svc] } = await db.query("SELECT id, name FROM services WHERE tenant_id = $1 AND slug = 'womens-cut'", [t.id]);
  const start = DateTime.now().setZone(t.timezone).plus({ days: 3 }).set({ hour: 10, minute: 0, second: 0, millisecond: 0 }).toISO();
  const token = 'zz-nf-guest-token-000000000000000000';
  await db.query(
    `INSERT INTO appointments (tenant_id, ref, stylist_id, service_id, contact_id, starts_at, duration_min, buffer_min,
                               during, guest_name, guest_email, guest_phone, manage_token, channel, notes, price_cents, status)
     VALUES ($1, 'ZZNF1', $2, $3, $4, $5::timestamptz, 60, 0, tstzrange($5::timestamptz, $5::timestamptz + interval '60 minutes'),
             'ZZ NF Client', 'zz-nf@example.com', '8135550177', $6, 'online', $7, 6000, 'booked')`,
    [t.id, ninaChair, svc.id, c.id, start, token, 'Services: Women\'s Cut, Gloss or Toner\nFor: Myself'],
  );
  return { t, c, token, nina: await sessionFor(nina), other: await sessionFor(other) };
}

const ticketPath = '/api/staff/appointment?ref=ZZNF1';

test("the visit's note is edited from its ticket, and the app's own line in it is kept", { skip }, async () => {
  const db = pool();
  try {
    const { c, nina, other } = await setup(db);
    const save = (who, body) => call(appointment, who, 'POST', '/api/staff/appointment', { ref: 'ZZNF1', action: 'note', ...body });

    const before = (await call(appointment, nina, 'GET', ticketPath)).body;
    assert.equal(before.noteText, 'For: Myself', 'what is edited leaves the app\'s own line out');
    assert.match(before.service, /Women's Cut \+ Gloss or Toner/);

    const r = await save(nina, { note: '  Sensitive scalp.\nBring photos  ', was: before.noteText });
    assert.equal(r.status, 200);
    assert.equal(r.body.noteText, 'Sensitive scalp.\nBring photos');
    assert.equal(r.body.service, before.service, 'the visit still says every service it was booked with');
    const { rows: [row] } = await db.query("SELECT notes FROM appointments WHERE ref = 'ZZNF1'");
    assert.equal(row.notes, "Services: Women's Cut, Gloss or Toner\nSensitive scalp.\nBring photos");

    // Opened before somebody else saved: refused, with what it says now.
    const stale = await save(nina, { note: 'Mine', was: before.noteText });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, 'TEXT_CHANGED');
    assert.equal(stale.body.now, 'Sensitive scalp.\nBring photos');

    // A line that would rename the visit is refused, and so is a missing or huge one.
    assert.equal((await save(nina, { note: 'Services: Perm', was: r.body.noteText })).status, 400);
    assert.equal((await save(nina, { was: r.body.noteText })).status, 400);
    assert.equal((await save(nina, { note: 'x'.repeat(2001), was: r.body.noteText })).status, 400);

    // Another chair's visit is not found, and nothing above changed it.
    assert.equal((await save(other, { note: 'Not mine', was: r.body.noteText })).status, 404);
    assert.equal((await call(appointment, nina, 'GET', ticketPath)).body.noteText, 'Sensitive scalp.\nBring photos');

    // Cleared, the app's line still stays.
    const cleared = await save(nina, { note: '', was: r.body.noteText });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.body.noteText, '');
    assert.equal(cleared.body.service, before.service);

    const person = (await call(contacts, nina, 'GET', `/api/staff/contacts?id=${c.id}`)).body;
    const said = person.activity.filter((e) => e.title === 'Appointment note edited');
    assert.equal(said.length, 2, 'each change once, on the Admin activity');
    assert.equal(said[0].by?.name, 'ZZ NF Nina');
  } finally { await cleanup(db); }
});

test("editing the note of a done visit or a No Show leaves its day on the Activity alone", { skip }, async () => {
  const db = pool();
  try {
    const { c, nina } = await setup(db);
    const marked = DateTime.now().minus({ days: 2 }).startOf('second');
    const shown = async (title) => {
      const person = (await call(contacts, nina, 'GET', `/api/staff/contacts?id=${c.id}`)).body;
      const lines = person.activity.filter((e) => e.title === title);
      assert.equal(lines.length, 1, title);
      return new Date(lines[0].at).getTime();
    };
    // The app dates both by updated_at, which is when somebody marked them
    // (Boss's review of e2fa3fe, 2026-12-15).
    for (const [status, title] of [['completed', 'Marked as done'], ['no_show', 'No Show']]) {
      await db.query("UPDATE appointments SET status = $1, updated_at = $2::timestamptz, notes = '' WHERE ref = 'ZZNF1'", [status, marked.toISO()]);
      assert.equal(await shown(title), marked.toMillis());
      const r = await call(appointment, nina, 'POST', '/api/staff/appointment', { ref: 'ZZNF1', action: 'note', note: `Edited after ${status}`, was: '' });
      assert.equal(r.status, 200);
      assert.equal(r.body.noteText, `Edited after ${status}`, 'the note itself is saved');
      assert.equal(await shown(title), marked.toMillis(), `${title} keeps the day it was marked`);
    }
    // A visit still booked is marked as changed, so its Google copy follows.
    await db.query("UPDATE appointments SET status = 'booked', updated_at = $1::timestamptz, notes = '' WHERE ref = 'ZZNF1'", [marked.toISO()]);
    assert.equal((await call(appointment, nina, 'POST', '/api/staff/appointment', { ref: 'ZZNF1', action: 'note', note: 'Bring photos', was: '' })).status, 200);
    const { rows: [row] } = await db.query("SELECT updated_at FROM appointments WHERE ref = 'ZZNF1'");
    assert.ok(row.updated_at.getTime() > marked.toMillis());
  } finally { await cleanup(db); }
});

test("the client's notes and color formula are edited whole, by who can open the client", { skip }, async () => {
  const db = pool();
  const host = process.env.DEFAULT_TENANT;
  process.env.DEFAULT_TENANT = 'synergy';
  try {
    const { c, nina, other, token } = await setup(db);
    const get = async () => (await call(contacts, nina, 'GET', `/api/staff/contacts?id=${c.id}`)).body;
    const save = (who, op, text, was) => call(contacts, who, 'PATCH', '/api/staff/contacts', { id: c.id, op, text, was });

    const first = await get();
    assert.equal(first.contact.formula, '', 'no formula yet');

    const n = await save(nina, 'notes', 'Likes coffee now', 'Likes tea');
    assert.equal(n.status, 200);
    assert.equal(n.body.text, 'Likes coffee now');
    const f = await save(nina, 'formula', 'ZZSECRET 6N + 7N, 20 vol, 35 min', '');
    assert.equal(f.status, 200);

    const now = await get();
    assert.equal(now.contact.notes, 'Likes coffee now');
    assert.equal(now.contact.formula, 'ZZSECRET 6N + 7N, 20 vol, 35 min');
    assert.equal(now.contact.name, 'ZZ NF Client', 'nothing else about them changed');
    assert.equal(now.contact.email, 'zz-nf@example.com');

    // Two people at once: the second is told, and nothing is lost.
    const stale = await save(nina, 'formula', 'Other mix', '');
    assert.equal(stale.status, 409);
    assert.equal(stale.body.now, 'ZZSECRET 6N + 7N, 20 vol, 35 min');
    assert.equal((await save(nina, 'formula', 'x'.repeat(2001), now.contact.formula)).status, 400);
    assert.equal((await save(nina, 'formula', undefined, now.contact.formula)).status, 400);

    // A stylist who does not have this client gets nothing and changes nothing.
    assert.equal((await save(other, 'formula', 'Not mine', now.contact.formula)).status, 404);
    assert.equal((await save(other, 'notes', 'Not mine', now.contact.notes)).status, 404);
    assert.equal((await get()).contact.formula, now.contact.formula);

    // Who changed it is kept, and the old formula with it, but not printed in the list.
    const said = now.activity.find((e) => e.title === 'Formula edited');
    assert.equal(said?.by?.name, 'ZZ NF Nina');
    assert.doesNotMatch(JSON.stringify(now.activity), /ZZSECRET/);
    const { rows: [log] } = await db.query("SELECT new_value FROM contact_changes WHERE contact_id = $1 AND field = 'formula'", [c.id]);
    assert.equal(log.new_value, 'ZZSECRET 6N + 7N, 20 vol, 35 min');

    // The ticket says whether there is one, and the client's own page has neither it nor the visit's note.
    const ticket = (await call(appointment, nina, 'GET', ticketPath)).body;
    assert.equal(ticket.hasFormula, true);
    const guest = await call(guestPage, '', 'GET', `/api/appointment?ref=ZZNF1&t=${token}`);
    assert.equal(guest.status, 200);
    assert.doesNotMatch(JSON.stringify(guest.body), /ZZSECRET|For: Myself|coffee/);
    assert.equal('notes' in guest.body, false, "the team's note is not sent to the client's page");
  } finally {
    if (host === undefined) delete process.env.DEFAULT_TENANT; else process.env.DEFAULT_TENANT = host;
    await cleanup(db);
  }
});
