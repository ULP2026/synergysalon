/**
 * The salon device's own login (Luis, 2026-12-16, ClickUp 1k58pwrkan6: only
 * the salon's device sees every book, each stylist only their own). Role
 * "Salon device", given by the owner or an admin. Driven through the real
 * handlers:
 *
 * - it sees, books, moves and checks in every stylist's visits, and every client;
 * - it has nothing of the owner's: team, settings, money, payroll, refunds,
 *   reports, histories, imports, deletes, or its own email and password;
 * - it is a device, not a person: no setup, no chair, no calendar, no clock;
 * - a stylist still sees only her own book, and the owner everyone's.
 *
 * Commits ZZ rows (sessions need a real user), and removes them after.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { DateTime } from 'luxon';

import { canManageTeam, createSession, isSalonDevice, needsOnboarding } from '../api/_lib/auth.js';
import { pool, transaction } from '../api/_lib/db.js';
import { ensureSchema } from '../api/_lib/ensure-schema.js';
import { chairLoginSql } from '../api/_lib/google-busy.js';
import { checkChange } from '../api/_lib/karen-changes.js';
import { deskReply } from '../api/_lib/karen-desk.js';
import { syncStylist } from '../api/_lib/roster.js';
import { seesAll, seesAllBooks } from '../api/_lib/scope.js';
import { tenantForUser } from '../api/_lib/tenant.js';
import appointment from '../api/staff/_routes/appointment.js';
import availability from '../api/staff/_routes/availability.js';
import business from '../api/staff/_routes/business.js';
import calendars from '../api/staff/_routes/calendars.js';
import clock from '../api/staff/_routes/clock.js';
import contacts from '../api/staff/_routes/contacts.js';
import diary from '../api/staff/_routes/diary.js';
import home from '../api/staff/_routes/home.js';
import invite from '../api/staff/_routes/invite.js';
import karen from '../api/staff/_routes/karen.js';
import meRoute from '../api/staff/_routes/me.js';
import money from '../api/staff/_routes/money.js';
import payroll from '../api/staff/_routes/payroll.js';
import profile from '../api/staff/_routes/profile.js';
import stripe from '../api/staff/_routes/stripe.js';
import team from '../api/staff/_routes/team.js';

const skip = process.env.DATABASE_URL ? false : 'DATABASE_URL is not set';

async function call(route, cookie, method, path, body) {
  return new Promise((resolve) => {
    const out = {
      statusCode: 200, headers: {},
      status(c) { this.statusCode = c; return this; },
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; return this; },
      end(text) {
        let parsed = null;
        try { parsed = text ? JSON.parse(text) : null; } catch { parsed = String(text); }
        resolve({ status: this.statusCode, body: parsed, headers: this.headers });
      },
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
  await db.query("DELETE FROM message_sends WHERE to_email LIKE 'zz-dev-%'");
  await db.query("DELETE FROM appointments WHERE ref LIKE 'ZZDEV%'");
  await db.query("DELETE FROM contacts WHERE name LIKE 'ZZ DEV %'");
  await db.query("DELETE FROM time_off WHERE stylist_id IN (SELECT id FROM stylists WHERE slug LIKE 'zz-dev-%' OR name LIKE 'Zzdev%')");
  await db.query("UPDATE stylists SET staff_user_id = NULL WHERE staff_user_id IN (SELECT id FROM staff_users WHERE email LIKE 'zz-dev-%')");
  await db.query("DELETE FROM stylists WHERE slug LIKE 'zz-dev-%' OR name LIKE 'Zzdev%'");
  await db.query("DELETE FROM staff_sessions WHERE user_id IN (SELECT id FROM staff_users WHERE email LIKE 'zz-dev-%')");
  await db.query("DELETE FROM staff_users WHERE email LIKE 'zz-dev-%'");
}

/** An owner, two stylists with a chair, hours, a calendar and a visit each, and the device. */
async function withSalon(run) {
  const db = pool();
  await ensureSchema();
  await cleanup(db);
  const key = process.env.RESEND_API_KEY;
  delete process.env.RESEND_API_KEY;
  try {
    const { rows: [t] } = await db.query("SELECT id, timezone FROM tenants WHERE slug = 'synergy'");
    const add = async (tag, name, role) => (await db.query(
      `INSERT INTO staff_users (tenant_id, email, password_hash, name, role, onboarded_at)
       VALUES ($1, $2, 'x', $3, $4, now()) RETURNING *`, [t.id, `zz-dev-${tag}@example.com`, name, role],
    )).rows[0];
    const owner = await add('owner', 'Zzdevowner ZZ', 'owner');
    const nina = await add('nina', 'Zzdevnina ZZ', 'stylist');
    const rosa = await add('rosa', 'Zzdevrosa ZZ', 'stylist');
    const { rows: [svc] } = await db.query(
      "SELECT id, slug FROM services WHERE tenant_id = $1 AND active AND category = 'cuts' ORDER BY sort_order LIMIT 1", [t.id]);
    const chairs = {};
    for (const [tag, u] of [['nina', nina], ['rosa', rosa]]) {
      chairs[tag] = (await db.query(
        'INSERT INTO stylists (tenant_id, slug, name, active, staff_user_id) VALUES ($1, $2, $3, true, $4) RETURNING id',
        [t.id, `zz-dev-${tag}`, u.name, u.id],
      )).rows[0].id;
      await db.query('INSERT INTO stylist_services (stylist_id, service_id) VALUES ($1, $2)', [chairs[tag], svc.id]);
      for (let wd = 0; wd < 7; wd += 1) {
        await db.query("INSERT INTO stylist_hours (stylist_id, weekday, starts_at, ends_at) VALUES ($1, $2, '08:00', '20:00')", [chairs[tag], wd]);
      }
    }
    await db.query(
      "UPDATE staff_users SET google_ics = 'https://calendar.google.com/calendar/ical/x/private-a/basic.ics', google_email = 'zz-private@example.com', services = '{\"lunch\": false}' WHERE id = ANY($1::uuid[])",
      [[nina.id, rosa.id]]);
    const day = DateTime.now().setZone(t.timezone).startOf('day').plus({ days: 8 });
    const client = async (name) => (await db.query(
      "INSERT INTO contacts (tenant_id, name, email, phone) VALUES ($1, $2, 'zz-dev-client@example.com', '8135550199') RETURNING id", [t.id, name],
    )).rows[0].id;
    const book = async (ref, stylistId, contactId, at) => db.query(
      `INSERT INTO appointments (tenant_id, ref, stylist_id, service_id, contact_id, starts_at, duration_min, buffer_min,
                                 during, guest_name, guest_email, guest_phone, manage_token, channel, price_cents, status)
       VALUES ($1, $2, $3, $4, $5, $6::timestamptz, 60, 0, tstzrange($6::timestamptz, $6::timestamptz + interval '60 minutes'),
               'ZZ DEV Guest', 'zz-dev-client@example.com', '8135550199', $7, 'staff', 7700, 'booked')`,
      [t.id, ref, stylistId, svc.id, contactId, at.toISO(), `tok-${ref}`]);
    const ninaClient = await client('ZZ DEV Ninas');
    const rosaClient = await client('ZZ DEV Rosas');
    await book('ZZDEV1', chairs.nina, ninaClient, day.set({ hour: 10 }));
    await book('ZZDEV2', chairs.rosa, rosaClient, day.set({ hour: 12 }));
    await run({ db, t, owner, nina, rosa, chairs, svc, day, ninaClient, rosaClient, add });
  } finally {
    if (key !== undefined) process.env.RESEND_API_KEY = key;
    await cleanup(db);
  }
}

test('the owner adds the device login: no phone, no setup, straight in', { skip }, async () => {
  await withSalon(async ({ db, owner, nina }) => {
    const make = { action: 'create', name: 'Zzdevsalon Device', email: 'zz-dev-device@example.com', role: 'device' };
    assert.equal((await call(team, await sessionFor(nina), 'POST', '/api/staff/team', make)).status, 403, 'a stylist cannot make one');
    const o = await sessionFor(owner);
    const made = await call(team, o, 'POST', '/api/staff/team', make);
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal(made.body.member.role, 'device');

    const listed = (await call(team, o, 'GET', '/api/staff/team')).body.members.find((m) => m.email === make.email);
    assert.equal(listed.onboarding, false, 'nothing to set up, so never "Setting up"');
    assert.equal(listed.admin, false);

    const token = new URL(made.body.invite.link).searchParams.get('t');
    const first = await call(invite, '', 'POST', '/api/staff/invite', { t: token, password: 'zz-device-password-1' });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const cookie = String(first.headers['set-cookie']).split(';')[0];
    const mine = await call(meRoute, cookie, 'GET', '/api/staff/me');
    assert.equal(mine.body.user.onboarding, false);
    assert.equal(mine.body.user.device, true);
    assert.equal(mine.body.user.seesAll, true);
    assert.equal(mine.body.user.canManageTeam, false);
    assert.equal(mine.body.user.canAdmin, false);
    // The link is spent: it never comes back as "finish setting up".
    assert.equal((await call(invite, '', 'GET', `/api/staff/invite?t=${token}`)).status, 410);
    const again = await call(team, o, 'POST', '/api/staff/team', { id: listed.id, action: 'reinvite' });
    assert.equal(again.status, 409, 'nothing to resend once its password is chosen');
    const { rows: [n] } = await db.query('SELECT count(*)::int AS n FROM stylists WHERE staff_user_id = $1', [listed.id]);
    assert.equal(n.n, 0);
  });
});

test('the device sees and works every stylist\'s book; a stylist still only hers', { skip }, async () => {
  await withSalon(async ({ db, t, owner, nina, chairs, svc, day, ninaClient, rosaClient, add }) => {
    const dev = await add('device', 'Zzdevsalon Device', 'device');
    assert.ok(isSalonDevice(dev) && seesAllBooks(dev) && !seesAll(dev) && !canManageTeam(dev) && !needsOnboarding({ ...dev, onboarding: true }));
    const d = await sessionFor(dev);
    const refs = (r) => r.body.appointments.map((a) => a.ref).filter((x) => x.startsWith('ZZDEV')).sort();
    const path = `/api/staff/diary?date=${day.toISODate()}`;

    const book = await call(diary, d, 'GET', path);
    assert.equal(book.status, 200);
    assert.deepEqual(refs(book), ['ZZDEV1', 'ZZDEV2']);
    assert.deepEqual(book.body.mine, [], 'no chair of its own');
    const slugs = book.body.calendars.map((c) => c.slug);
    assert.ok(slugs.includes('zz-dev-nina') && slugs.includes('zz-dev-rosa'));
    const cols = book.body.team.filter((c) => /^Zzdev(nina|rosa)/.test(c.name));
    assert.equal(cols.length, 2, 'a column for each stylist');
    assert.ok(!JSON.stringify(book.body).includes('zz-private@example.com'), "nobody's Google account is shown on it");
    const month = await call(diary, d, 'GET', `/api/staff/diary?month=${day.toFormat('yyyy-MM')}`);
    assert.deepEqual(refs(month), ['ZZDEV1', 'ZZDEV2']);
    assert.deepEqual(refs(await call(diary, await sessionFor(nina), 'GET', path)), ['ZZDEV1'], 'the stylist: her own only');
    assert.deepEqual(refs(await call(diary, await sessionFor(owner), 'GET', path)), ['ZZDEV1', 'ZZDEV2'], 'the owner: everyone');

    // What New appointment and the Clients filters are drawn from.
    const mine = (await call(meRoute, d, 'GET', '/api/staff/me')).body;
    for (const s of ['zz-dev-nina', 'zz-dev-rosa']) assert.ok(mine.stylists.some((x) => x.slug === s), s);

    // Every ticket, and the desk's work on it.
    for (const ref of ['ZZDEV1', 'ZZDEV2']) assert.equal((await call(appointment, d, 'GET', `/api/staff/appointment?ref=${ref}`)).status, 200);
    const act = (ref, action, more = {}) => call(appointment, d, 'POST', '/api/staff/appointment', { ref, action, ...more });
    assert.equal((await act('ZZDEV2', 'check_in')).status, 200);
    assert.equal((await act('ZZDEV2', 'undo_check_in')).status, 200);
    const moved = await act('ZZDEV1', 'move', { start: day.set({ hour: 15 }).toISO(), stylist: 'zz-dev-rosa', notify: false });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    const { rows: [at] } = await db.query("SELECT stylist_id FROM appointments WHERE ref = 'ZZDEV1'");
    assert.equal(at.stylist_id, chairs.rosa, 'from one stylist to the other');
    assert.equal((await act('ZZDEV1', 'delete')).status, 403, 'but never deletes one');
    const times = await call(availability, d, 'GET',
      `/api/staff/availability?service=${svc.slug}&stylist=zz-dev-nina&date=${day.toISODate()}&to=${day.toISODate()}`);
    assert.equal(times.status, 200, JSON.stringify(times.body));
    assert.ok(times.body.days[0].slots.length, 'times with any stylist');
    const block = await call(diary, d, 'POST', '/api/staff/diary', { stylist: 'zz-dev-nina', date: day.toISODate(), from: '17:00', to: '18:00', reason: 'ZZ' });
    assert.equal(block.status, 201, JSON.stringify(block.body));

    // Every client.
    const list = (await call(contacts, d, 'GET', '/api/staff/contacts?q=ZZ%20DEV&stylists=1')).body;
    assert.deepEqual(list.contacts.map((c) => c.name).sort(), ['ZZ DEV Ninas', 'ZZ DEV Rosas']);
    assert.ok(list.stylists.some((s) => s.slug === 'zz-dev-rosa'));
    for (const id of [ninaClient, rosaClient]) assert.equal((await call(contacts, d, 'GET', `/api/staff/contacts?id=${id}`)).status, 200);
    const added = await call(contacts, d, 'POST', '/api/staff/contacts', { name: 'ZZ DEV Walkin', phone: '8135550142' });
    assert.equal(added.status, 201);

    // Home counts the whole salon, without what it earned.
    const h = (await call(home, d, 'GET', '/api/staff/home')).body;
    assert.ok(h.upcoming.length >= 2);
    assert.equal(h.today.value, undefined);
    assert.equal(h.charts.value, undefined);
    assert.ok(!h.layout.some((w) => ['value', 'stylists'].includes(w.id)));
    assert.equal(h.canCustomize, false);

    // The desk needs each stylist's no-show terms to book with them, and nothing about their pay.
    const m = (await call(money, d, 'GET', '/api/staff/money')).body;
    assert.ok(m.chairs['zz-dev-nina'] && m.chairs['zz-dev-rosa']);
    assert.deepEqual(m.stylists, []);
    assert.equal(m.pendingPay, undefined);
    assert.equal(m.canEdit, false);
    assert.equal(m.canReview, false);

    // Karen, for it: everyone's book, nobody's hours or prices.
    const tenant = await tenantForUser(dev);
    const who = { tenant, user: dev };
    const hours = await checkChange(who, { type: 'hours', stylist: 'zz-dev-nina', days: [{ weekday: 'monday', shifts: [] }] });
    assert.match(hours.error, /salon device/i);
    const price = await checkChange(who, { type: 'service', stylist: 'zz-dev-nina', changes: [{ service: svc.slug, on: false }] });
    assert.match(price.error, /salon device/i);
    const seen = [];
    const steps = [['team', {}], ['find_clients', { search: 'ZZ DEV' }]];
    await deskReply({ tenant, user: dev, messages: [{ role: 'user', content: 'ZZ' }] }, {
      messages: {
        async create(params) {
          const last = params.messages.at(-1);
          const r = Array.isArray(last.content) ? last.content.find((b) => b.type === 'tool_result') : null;
          if (r) seen.push(JSON.parse(r.content));
          const step = steps[seen.length];
          return step
            ? { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: `t${seen.length}`, name: step[0], input: step[1] }] }
            : { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done.' }] };
        },
      },
    });
    assert.ok(seen[0].stylists.some((s) => s.slug === 'zz-dev-nina'));
    assert.equal(seen[1].count ?? seen[1].clients.length, 3);
  });
});

test('nothing of the owner\'s opens on the device, whatever it asks for', { skip }, async () => {
  await withSalon(async ({ db, owner, nina, ninaClient, add }) => {
    const dev = await add('device', 'Zzdevsalon Device', 'device');
    const d = await sessionFor(dev);
    const refused = async (what, route, method, path, body, status = 403) => {
      const r = await call(route, d, method, path, body);
      assert.equal(r.status, status, `${what}: ${r.status} ${JSON.stringify(r.body)?.slice(0, 200)}`);
    };
    // The team: names and faces only, and no change to it.
    const roster = await call(team, d, 'GET', '/api/staff/team');
    assert.equal(roster.body.roster, true);
    assert.ok(roster.body.members.every((m) => m.email === undefined && m.phone === undefined));
    await refused('a role', team, 'POST', '/api/staff/team', { id: dev.id, action: 'role', role: 'owner' });
    await refused('adding', team, 'POST', '/api/staff/team', { action: 'create', name: 'ZZ', email: 'zz-dev-x@example.com', role: 'owner' });
    // Its own sign-in is the owner's to change: whoever holds the device could lock the salon out of it.
    for (const body of [{ email: 'zz-dev-mine@example.com' }, { name: 'Zzdevmine' }, { currentPassword: 'x', newPassword: 'zz-long-password-2' }, { services: { cuts: { on: true } } }]) {
      await refused(`profile ${Object.keys(body)}`, profile, 'PATCH', '/api/staff/profile', body);
    }
    await refused('a calendar of its own', calendars, 'GET', '/api/staff/calendars');
    await refused('connecting one', calendars, 'POST', '/api/staff/calendars', { action: 'regenerate' });
    // Money and reports.
    await refused('payroll', payroll, 'GET', '/api/staff/payroll');
    await refused('a cash out', payroll, 'POST', '/api/staff/payroll', { action: 'connect' });
    for (const q of ['finance=1', 'automations', 'sends=confirmation', 'history=1', 'cashouts', 'prices=1', 'recipients=confirmation']) {
      await refused(q, business, 'GET', `/api/staff/business?${q}`);
    }
    for (const body of [{ automation: 'confirmation', on: false }, { cashout: { amount: 5 } }, { phone: '8135550000' }, { showPrices: false }]) {
      await refused(`settings ${Object.keys(body)}`, business, 'PATCH', '/api/staff/business', body);
    }
    await refused('fees', money, 'GET', '/api/staff/money?fees=pending');
    await refused('one fee', money, 'GET', '/api/staff/money?fee=00000000-0000-4000-8000-000000000000');
    await refused('deciding a fee', money, 'PATCH', '/api/staff/money', { fee: '00000000-0000-4000-8000-000000000000', action: 'waive' });
    await refused('a no-show policy', money, 'PATCH', '/api/staff/money', { noShow: { stylist: 'zz-dev-nina', on: false } });
    await refused("the salon's Stripe", stripe, 'GET', '/api/staff/stripe');
    // Karen's histories.
    await refused('calls', karen, 'GET', '/api/staff/karen?calls=1');
    await refused('the inbox', karen, 'GET', '/api/staff/karen?mail=threads');
    await refused('her settings', karen, 'PATCH', '/api/staff/karen', { instructions: 'ZZ' });
    const people = (await call(karen, d, 'GET', '/api/staff/karen?history=people')).body.people;
    assert.ok(people.every((p) => String(p.id) === String(dev.id)), 'only what was said on the device');
    // Clients by the hundred.
    await refused('an import', contacts, 'POST', '/api/staff/contacts', { op: 'import', rows: [{ name: 'ZZ DEV In', phone: '8135550143' }] });
    await refused('deleting a client', contacts, 'DELETE', `/api/staff/contacts?id=${ninaClient}`);
    await refused('bulk delete', contacts, 'DELETE', '/api/staff/contacts', { ids: [ninaClient], confirm: 'DELETE' });
    await refused('Home\'s layout', home, 'PATCH', '/api/staff/home', { layout: null });
    // The time clock is a person's.
    const on = await call(team, await sessionFor(owner), 'POST', '/api/staff/team', { id: dev.id, action: 'update', timeClock: true });
    assert.equal(on.status, 400);
    await db.query('UPDATE staff_users SET time_clock = true WHERE id = $1', [dev.id]);
    assert.equal((await call(clock, d, 'GET', '/api/staff/clock')).body.enabled, false);
    // The one thing of the salon's it reads: its name, address and hours.
    const shop = await call(business, d, 'GET', '/api/staff/business');
    assert.equal(shop.status, 200);
    assert.equal(shop.body.canEdit, false);
    assert.equal((await call(diary, await sessionFor(nina), 'GET', '/api/staff/diary')).status, 200);
  });
});

test('a device is never a stylist, and a stylist with visits to come cannot become one', { skip }, async () => {
  await withSalon(async ({ db, t, owner, nina, chairs, add }) => {
    const dev = await add('device', 'Zzdevsalon Device', 'device');
    const row = await transaction((c) => syncStylist(c, t.id, { id: dev.id, name: dev.name }, { services: { cuts: { on: true } } }));
    assert.equal(row, null, 'switching a service on makes it no chair');
    const o = await sessionFor(owner);
    const set = (body) => call(team, o, 'POST', '/api/staff/team', { id: nina.id, ...body });
    await db.query(`UPDATE staff_users SET services = '{"cuts": {"on": true}}', phone = '8135550177' WHERE id = $1`, [nina.id]);
    for (const body of [{ action: 'role', role: 'device' }, { action: 'update', role: 'device' }]) {
      const r = await set(body);
      assert.equal(r.status, 409, JSON.stringify(r.body));
      assert.equal(r.body.code, 'HAS_APPOINTMENTS');
    }
    const { rows: [still] } = await db.query('SELECT role::text, (SELECT active FROM stylists WHERE id = $2) AS active FROM staff_users WHERE id = $1', [nina.id, chairs.nina]);
    assert.deepEqual(still, { role: 'stylist', active: true }, 'nothing changed');
    await db.query("UPDATE appointments SET status = 'cancelled' WHERE ref = 'ZZDEV1'");
    assert.equal((await set({ action: 'role', role: 'device' })).status, 200);
    const { rows: [now] } = await db.query('SELECT s.active, u.phone FROM stylists s JOIN staff_users u ON u.id = s.staff_user_id WHERE s.id = $1', [chairs.nina]);
    assert.deepEqual(now, { active: false, phone: '' }, 'off the booking page, and no number Karen would answer');
    await set({ action: 'update', phone: '8135550177', name: 'Zzdevnina ZZ' });
    assert.equal((await db.query('SELECT phone FROM staff_users WHERE id = $1', [nina.id])).rows[0].phone, '');

    // Somebody asking to join is a person.
    const asker = await add('asker', 'Zzdevasker ZZ', 'front_desk');
    await db.query("UPDATE staff_users SET status = 'pending', active = false WHERE id = $1", [asker.id]);
    assert.equal((await call(team, o, 'POST', '/api/staff/team', { id: asker.id, action: 'approve', role: 'device' })).status, 400);
  });
});

test("a device named after a stylist never takes that stylist's chair", { skip }, async () => {
  await withSalon(async ({ db, t, add }) => {
    const dev = await add('device', 'Zzdevdina iPad', 'device');
    await db.query("INSERT INTO stylists (tenant_id, slug, name, active) VALUES ($1, 'zz-dev-dina', 'Zzdevdina Lara', true)", [t.id]);
    const matched = async () => (await db.query(
      `SELECT u.id FROM stylists s JOIN staff_users u ON ${chairLoginSql('s', 'u')} WHERE s.slug = 'zz-dev-dina'`)).rows.map((r) => r.id);
    assert.ok(!(await matched()).includes(dev.id));
    const owner = await add('dinaowner', 'Zzdevdina ZZ', 'owner');
    assert.deepEqual(await matched(), [owner.id], "her own login still is");
  });
});
