/**
 * A stylist sees only their own calendar (Luis, 2026-12-16, after Sydaria:
 * "Every stylist individually should NOT have access to the pay or book of
 * anybody else"). For a day (2026-12-15) the Appt. Book dropdown gave every
 * stylist the others' busy times through see=all; asking for it now changes
 * nothing, so an old tab or a typed address gets no more than the screen.
 *
 * Commits ZZ rows (sessions need a real user), and removes them after.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { DateTime } from 'luxon';

import { createSession } from '../api/_lib/auth.js';
import { pool } from '../api/_lib/db.js';
import appointment from '../api/staff/_routes/appointment.js';
import diary from '../api/staff/_routes/diary.js';

const url = process.env.DATABASE_URL;
const skip = url ? false : 'DATABASE_URL is not set';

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
  await db.query("DELETE FROM appointments WHERE ref LIKE 'ZZSA%'");
  await db.query("DELETE FROM contacts WHERE name LIKE 'ZZ SA %'");
  await db.query("DELETE FROM time_off WHERE reason LIKE 'ZZ SA %'");
  await db.query("UPDATE stylists SET staff_user_id = NULL WHERE staff_user_id IN (SELECT id FROM staff_users WHERE email LIKE 'zz-sa-%')");
  await db.query("DELETE FROM stylists WHERE slug LIKE 'zz-sa-%'");
  await db.query("DELETE FROM staff_sessions WHERE user_id IN (SELECT id FROM staff_users WHERE email LIKE 'zz-sa-%')");
  await db.query("DELETE FROM staff_users WHERE email LIKE 'zz-sa-%'");
}

test("a stylist gets nothing of another stylist's calendar, asked for or not", { skip }, async () => {
  const db = pool();
  await cleanup(db);
  try {
    const { rows: [t] } = await db.query("SELECT id, timezone FROM tenants WHERE slug = 'synergy'");
    const add = async (email, name, role) => (await db.query(
      `INSERT INTO staff_users (tenant_id, email, password_hash, name, role, onboarded_at)
       VALUES ($1, $2, 'x', $3, $4, now()) RETURNING *`, [t.id, email, name, role],
    )).rows[0];
    const owner = await add('zz-sa-owner@example.com', 'ZZ SA Owner', 'owner');
    const nina = await add('zz-sa-nina@example.com', 'ZZ SA Nina', 'stylist');
    const other = await add('zz-sa-other@example.com', 'ZZ SA Other', 'stylist');
    const chair = async (slug, name, userId) => (await db.query(
      `INSERT INTO stylists (tenant_id, slug, name, active, staff_user_id) VALUES ($1, $2, $3, true, $4) RETURNING id`,
      [t.id, slug, name, userId],
    )).rows[0].id;
    const ninaChair = await chair('zz-sa-nina', 'ZZ SA Nina', nina.id);
    const otherChair = await chair('zz-sa-other', 'ZZ SA Other', other.id);
    await db.query(
      "UPDATE staff_users SET google_ics = 'https://calendar.google.com/calendar/ical/x/private-a/basic.ics' WHERE id = ANY($1::uuid[])",
      [[nina.id, other.id]],
    );
    const day = DateTime.now().setZone(t.timezone).plus({ days: 2 }).startOf('day');
    for (const id of [ninaChair, otherChair]) {
      await db.query("INSERT INTO stylist_hours (stylist_id, weekday, starts_at, ends_at) VALUES ($1, $2, '09:00', '17:00')",
        [id, day.weekday % 7]);
    }
    const { rows: [svc] } = await db.query('SELECT id FROM services WHERE tenant_id = $1 ORDER BY sort_order LIMIT 1', [t.id]);
    const book = async (ref, stylistId, name, hour, status = 'booked') => {
      const { rows: [c] } = await db.query(
        "INSERT INTO contacts (tenant_id, name, email, phone) VALUES ($1, $2, 'zz-sa@example.com', '8135550199') RETURNING id", [t.id, name],
      );
      const start = day.set({ hour }).toISO();
      await db.query(
        `INSERT INTO appointments (tenant_id, ref, stylist_id, service_id, contact_id, starts_at, duration_min, buffer_min,
                                   during, guest_name, guest_email, guest_phone, manage_token, channel, notes, price_cents, status)
         VALUES ($1, $2, $3, $4, $5, $6::timestamptz, 60, 0, tstzrange($6::timestamptz, $6::timestamptz + interval '60 minutes'),
                 $7, 'zz-sa@example.com', '8135550199', $8, 'staff', 'ZZ SA private note', 7700, $9)`,
        [t.id, ref, stylistId, svc.id, c.id, start, name, `tok-${ref}`, status],
      );
    };
    await book('ZZSA1', ninaChair, 'ZZ SA Nina Client', 10);
    await book('ZZSA2', otherChair, 'ZZ SA Other Client', 11);
    await book('ZZSA3', otherChair, 'ZZ SA Other Cancelled', 13, 'cancelled');
    // Their own grace period, which the day's answer carries per stylist.
    await db.query("UPDATE stylists SET noshow = '{\"on\": false, \"graceMin\": 45}' WHERE id = $1", [otherChair]);
    await db.query(
      `INSERT INTO time_off (tenant_id, stylist_id, during, reason)
       VALUES ($1, $2, tstzrange($3::timestamptz, $3::timestamptz + interval '30 minutes'), 'ZZ SA dentist')`,
      [t.id, otherChair, day.set({ hour: 15 }).toISO()],
    );

    const n = await sessionFor(nina);
    const o = await sessionFor(owner);
    const date = day.toISODate();

    // Another stylist's anything: visits, busy times, blocks, hours, grace
    // period, Google column, or a place in the dropdown.
    const noneOfTheirs = (body, what) => {
      const text = JSON.stringify(body);
      for (const theirs of ['zz-sa-other', 'ZZ SA Other', 'ZZSA2', 'ZZSA3', 'ZZ SA dentist', String(otherChair), String(other.id)]) {
        assert.ok(!text.includes(theirs), `${what}: no ${theirs}`);
      }
      assert.ok(!text.includes('busyOnly'), `${what}: no busy times of anybody else`);
    };

    for (const see of ['', '&see=all', '&see=zz-sa-other']) {
      const d = await call(diary, n, 'GET', `/api/staff/diary?date=${date}${see}`);
      assert.equal(d.status, 200);
      assert.deepEqual(d.body.appointments.map((a) => a.ref), ['ZZSA1'], `day${see}`);
      assert.equal(d.body.appointments[0].guestName, 'ZZ SA Nina Client', 'her own visit is as before');
      assert.deepEqual(d.body.mine, ['zz-sa-nina']);
      assert.deepEqual(d.body.calendars, [{ slug: 'zz-sa-nina', name: 'ZZ SA Nina' }], 'one calendar: no dropdown');
      assert.deepEqual(Object.keys(d.body.hours), ['zz-sa-nina']);
      assert.deepEqual(d.body.team.map((x) => x.stylistSlug), ['zz-sa-nina']);
      assert.equal(d.body.booked, 1);
      noneOfTheirs(d.body, `day${see}`);

      const m = await call(diary, n, 'GET', `/api/staff/diary?month=${day.toFormat('yyyy-MM')}${see}`);
      assert.equal(m.status, 200);
      assert.deepEqual(Object.keys(m.body.weekHours), ['zz-sa-nina']);
      noneOfTheirs(m.body, `month${see}`);
    }

    // Their ticket is still closed to her.
    assert.equal((await call(appointment, n, 'GET', '/api/staff/appointment?ref=ZZSA2')).status, 404);

    // Whoever sees the whole salon still does, with every calendar to choose.
    const ownerDay = await call(diary, o, 'GET', `/api/staff/diary?date=${date}&see=all`);
    const ob = ownerDay.body.appointments.find((a) => a.ref === 'ZZSA2');
    assert.equal(ob.guestName, 'ZZ SA Other Client');
    const cals = ownerDay.body.calendars.map((c) => c.slug);
    assert.ok(cals.includes('zz-sa-nina') && cals.includes('zz-sa-other'));
  } finally {
    await cleanup(db);
  }
});
