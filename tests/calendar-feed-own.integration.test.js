/**
 * The private calendar link (api/calendar.js) follows whose book it is
 * (Luis, 2026-12-16: a stylist sees only their own). It gave the whole
 * salon's day to any login with no active chair, so a stylist whose services
 * were switched off was handed everyone's clients. Only the owner's and
 * admins' is the salon's now; anyone else's is their own chair, and with no
 * chair it is empty. Removes its ZZ rows after.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { DateTime } from 'luxon';

import feed from '../api/calendar.js';
import { createSession } from '../api/_lib/auth.js';
import { pool } from '../api/_lib/db.js';
import { ensureSchema } from '../api/_lib/ensure-schema.js';
import calendars from '../api/staff/_routes/calendars.js';

const skip = process.env.DATABASE_URL ? false : 'DATABASE_URL is not set';

const call = (route, url, cookie = '') => new Promise((resolve) => {
  const out = {
    statusCode: 200, headers: {}, writableEnded: false,
    status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; return this; },
    end(text) { resolve({ status: this.statusCode, text: String(text ?? '') }); },
    send(text) { resolve({ status: this.statusCode, text: String(text ?? '') }); },
  };
  route({ method: 'GET', url, headers: { host: 'localhost', cookie } }, out);
});

async function cleanup(db) {
  await db.query("DELETE FROM appointments WHERE ref LIKE 'ZZFEED%'");
  await db.query("DELETE FROM stylists WHERE slug LIKE 'zz-feed-%'");
  await db.query("DELETE FROM staff_sessions WHERE user_id IN (SELECT id FROM staff_users WHERE email LIKE 'zz-feed-%')");
  await db.query("DELETE FROM staff_users WHERE email LIKE 'zz-feed-%'");
}

test('a private calendar link shows its own person\'s visits, and only the owner\'s the whole salon', { skip }, async () => {
  const db = pool();
  await ensureSchema();
  await cleanup(db);
  try {
    const { rows: [t] } = await db.query("SELECT id, timezone FROM tenants WHERE slug = 'synergy'");
    const { rows: [svc] } = await db.query('SELECT id FROM services WHERE tenant_id = $1 AND active LIMIT 1', [t.id]);
    const token = (c) => c.repeat(64);
    const add = async (tag, role, key) => (await db.query(
      `INSERT INTO staff_users (tenant_id, email, password_hash, name, role, onboarded_at, calendar_token)
       VALUES ($1, $2, 'x', $3, $4, now(), $5) RETURNING id, tenant_id`, [t.id, `zz-feed-${tag}@example.com`, `ZZ Feed ${tag}`, role, token(key)],
    )).rows[0];
    const owner = await add('owner', 'owner', 'a');
    const nina = await add('nina', 'stylist', 'b');
    const desk = await add('desk', 'front_desk', 'c');
    const chair = async (tag, user) => (await db.query(
      'INSERT INTO stylists (tenant_id, slug, name, active, staff_user_id) VALUES ($1, $2, $3, true, $4) RETURNING id',
      [t.id, `zz-feed-${tag}`, `ZZ Feed ${tag}`, user])).rows[0].id;
    const ninas = await chair('nina', nina.id);
    const other = await chair('other', null);
    const at = DateTime.now().setZone(t.timezone).startOf('day').plus({ days: 5, hours: 10 }).toISO();
    for (const [ref, s] of [['ZZFEED1', ninas], ['ZZFEED2', other]]) {
      await db.query(
        `INSERT INTO appointments (tenant_id, ref, stylist_id, service_id, starts_at, duration_min, buffer_min, during,
                                   guest_name, guest_email, guest_phone, manage_token, channel, status)
         VALUES ($1, $2, $3, $4, $5::timestamptz, 60, 0, tstzrange($5::timestamptz, $5::timestamptz + interval '1 hour'),
                 'ZZ Feed Guest', 'zz-feed-guest@example.com', '8135550188', $6, 'staff', 'booked')`,
        [t.id, ref, s, svc.id, at, `tok-${ref}`]);
    }
    const refs = async (key) => {
      const r = await call(feed, `/api/calendar?k=${token(key)}.ics`);
      assert.equal(r.status, 200, r.text.slice(0, 120));
      return [...new Set(r.text.match(/ZZFEED\d/g) || [])].sort();
    };
    assert.deepEqual(await refs('a'), ['ZZFEED1', 'ZZFEED2'], 'the owner: the salon');
    assert.deepEqual(await refs('b'), ['ZZFEED1'], 'the stylist: her own');
    assert.deepEqual(await refs('c'), [], 'no chair: nothing');
    await db.query('UPDATE stylists SET active = false WHERE id = $1', [ninas]);
    assert.deepEqual(await refs('b'), ['ZZFEED1'], 'her chair switched off: still only her own');
    // A login made the salon's device, or disabled, keeps no working link.
    await db.query("UPDATE staff_users SET role = 'device' WHERE id = $1", [desk.id]);
    assert.equal((await call(feed, `/api/calendar?k=${token('c')}.ics`)).status, 404);

    // Calendar settings says what the link holds.
    const says = async (u) => {
      const res = { headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; } };
      await createSession(res, u);
      return JSON.parse((await call(calendars, '/api/staff/calendars', String(res.headers['set-cookie']).split(';')[0])).text);
    };
    assert.equal((await says(owner)).scope, 'shop');
    const n = await says(nina);
    assert.equal(n.scope, 'mine');
    assert.equal(n.upcoming, 1);
  } finally {
    await cleanup(db);
  }
});
