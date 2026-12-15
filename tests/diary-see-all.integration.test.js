/**
 * A stylist can look at the other stylists' calendars (RJ, 2026-12-15:
 * "add a dropdown menu that allows users to view all stylists' calendars.
 * By default, it should display the currently selected stylist's
 * calendar"). Busy times only (RJ's choice): another chair's visits come
 * back as "Booked" with their times and nothing about the client, no ref to
 * open them by, and their blocks without a reason. Her own chair is as
 * before, the count is still hers, and the owner's answer is unchanged.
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

test("a stylist sees the other stylists' calendars as busy times only", { skip }, async () => {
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
    await db.query(
      `INSERT INTO time_off (tenant_id, stylist_id, during, reason)
       VALUES ($1, $2, tstzrange($3::timestamptz, $3::timestamptz + interval '30 minutes'), 'ZZ SA dentist')`,
      [t.id, otherChair, day.set({ hour: 15 }).toISO()],
    );

    const n = await sessionFor(nina);
    const o = await sessionFor(owner);
    const date = day.toISODate();

    // By default: her own calendar only, as before, and the list to choose from.
    const plain = await call(diary, n, 'GET', `/api/staff/diary?date=${date}`);
    assert.equal(plain.status, 200);
    assert.deepEqual(plain.body.appointments.map((a) => a.ref), ['ZZSA1']);
    assert.deepEqual(plain.body.mine, ['zz-sa-nina']);
    const cals = Object.fromEntries(plain.body.calendars.map((c) => [c.slug, c.name]));
    assert.equal(cals['zz-sa-nina'], 'ZZ SA Nina');
    assert.equal(cals['zz-sa-other'], 'ZZ SA Other');

    // All stylists: the other chair's visit as a busy time, nothing about the client.
    const all = await call(diary, n, 'GET', `/api/staff/diary?date=${date}&see=all`);
    assert.equal(all.status, 200);
    const own = all.body.appointments.find((a) => a.ref === 'ZZSA1');
    assert.equal(own.guestName, 'ZZ SA Nina Client', 'her own chair is as before');
    const theirs = all.body.appointments.filter((a) => a.stylistSlug === 'zz-sa-other');
    assert.equal(theirs.length, 1, 'their cancelled visit is not shown');
    const [busy] = theirs;
    assert.equal(busy.busyOnly, true);
    assert.equal(busy.ref, null, 'nothing to open it by');
    assert.equal(busy.status, 'busy');
    assert.equal(busy.guestName, 'Booked');
    assert.equal(busy.durationMin, 60);
    assert.equal(busy.startsAt && new Date(busy.startsAt).toISOString(), new Date(day.set({ hour: 11 }).toISO()).toISOString());
    const text = JSON.stringify(theirs);
    for (const secret of ['ZZ SA Other Client', '8135550199', 'zz-sa@example.com', 'ZZ SA private note', 'ZZSA2', '77']) {
      assert.ok(!text.includes(secret), `no ${secret} in another stylist's visit`);
    }
    const blk = all.body.blocks.find((b) => b.stylistSlug === 'zz-sa-other');
    assert.ok(blk, 'their block shows');
    assert.equal(blk.reason, null, 'without its reason');
    assert.equal(blk.busyOnly, true);
    assert.ok(!JSON.stringify(all.body).includes('ZZ SA dentist'));
    assert.deepEqual(all.body.hours['zz-sa-other'], [[540, 1020]], 'their hours, to grey the rest');
    const col = all.body.team.find((x) => x.stylistSlug === 'zz-sa-other');
    assert.ok(col, 'their column');
    assert.equal(col.account, null, 'not their Google account');
    assert.equal(all.body.booked, 1, 'the count is still her own');
    assert.deepEqual(all.body.mine, ['zz-sa-nina']);

    // The month, for Week and Month, the same way.
    const month = await call(diary, n, 'GET', `/api/staff/diary?month=${day.toFormat('yyyy-MM')}&see=all`);
    const mb = month.body.appointments.find((a) => a.stylistSlug === 'zz-sa-other');
    assert.equal(mb.busyOnly, true);
    assert.ok(!JSON.stringify(month.body.appointments).includes('ZZ SA Other Client'));
    assert.ok(month.body.weekHours['zz-sa-other'], 'their week hours');

    // Their ticket is still closed to her.
    assert.equal((await call(appointment, n, 'GET', '/api/staff/appointment?ref=ZZSA2')).status, 404);

    // The owner's answer is unchanged, the flag or not.
    const ownerDay = await call(diary, o, 'GET', `/api/staff/diary?date=${date}&see=all`);
    const ob = ownerDay.body.appointments.find((a) => a.ref === 'ZZSA2');
    assert.equal(ob.guestName, 'ZZ SA Other Client');
    assert.ok(!ob.busyOnly);
  } finally {
    await cleanup(db);
  }
});
