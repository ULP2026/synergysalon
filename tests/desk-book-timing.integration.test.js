/**
 * Initial, Process and Complete typed in Book Appointment, through the real
 * desk handler (POST /api/staff/book; Chief, 2026-12-11): the visit is booked
 * that long with that processing break; left empty, the stylist's own figures
 * apply; a bad set is refused with BAD_TIMING and nothing is booked.
 *
 * A ZZ stylist with no login (so no card is ever asked for) and a ZZ owner
 * login; every row is removed before and after. Nothing is sent: no email is
 * given, and the senders' keys are cleared for the run.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { DateTime } from 'luxon';

import { createSession } from '../api/_lib/auth.js';
import { pool } from '../api/_lib/db.js';
import book from '../api/staff/_routes/book.js';

const skip = process.env.DATABASE_URL ? false : 'DATABASE_URL is not set';
const SLUG = 'zz-desk-timing';
const OWNER = 'zz-desk-timing-owner@example.com';
const SENDERS = ['RESEND_API_KEY', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET', 'TOKEN_KEY', 'ANTHROPIC_API_KEY'];

function call(route, { cookie, body }) {
  return new Promise((resolve) => {
    const out = {
      statusCode: 200, headers: {},
      status(c) { this.statusCode = c; return this; },
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; return this; },
      end(text) { resolve({ status: this.statusCode, body: text ? JSON.parse(text) : null }); },
    };
    route({ method: 'POST', url: '/api/staff/book', headers: { cookie, host: 'localhost', origin: 'http://localhost' }, body }, out);
  });
}

async function cleanup(db) {
  const zz = `SELECT id FROM stylists WHERE slug = '${SLUG}'`;
  await db.query(`DELETE FROM appointments WHERE stylist_id IN (${zz}) OR guest_name LIKE 'ZZ Desk Timing%'`);
  await db.query("DELETE FROM contacts WHERE name LIKE 'ZZ Desk Timing%'");
  await db.query(`DELETE FROM stylist_hours WHERE stylist_id IN (${zz})`);
  await db.query(`DELETE FROM stylist_services WHERE stylist_id IN (${zz})`);
  await db.query(`DELETE FROM stylists WHERE slug = '${SLUG}'`);
  await db.query(`DELETE FROM staff_sessions WHERE user_id IN (SELECT id FROM staff_users WHERE email = '${OWNER}')`);
  await db.query(`DELETE FROM staff_users WHERE email = '${OWNER}'`);
}

test('the desk books the typed minutes and break, the stylist\'s own when none are typed, and refuses a bad set', { skip }, async () => {
  const db = pool();
  const saved = Object.fromEntries(SENDERS.map((k) => [k, process.env[k]]));
  for (const k of SENDERS) delete process.env[k];
  await cleanup(db);
  try {
    const { rows: [t] } = await db.query("SELECT id, timezone FROM tenants WHERE slug = 'synergy'");
    // Their own Color: 30 on, 30 processing, 30 to finish. Single Process
    // breaks for 45 at least (timing.js), so booked untyped it is 105.
    const { rows: [s] } = await db.query(
      `INSERT INTO stylists (tenant_id, slug, name, active, service_details)
       VALUES ($1, $2, 'Zzdesk Timing', true, $3::jsonb) RETURNING id`,
      [t.id, SLUG, JSON.stringify({ lunch: false, color: { on: true, start: 30, break: 30, finish: 30 } })]);
    await db.query(`INSERT INTO stylist_services (stylist_id, service_id)
                    SELECT $1, id FROM services WHERE tenant_id = $2 AND active ON CONFLICT DO NOTHING`, [s.id, t.id]);
    for (let d = 0; d <= 6; d += 1) {
      await db.query("INSERT INTO stylist_hours (stylist_id, weekday, starts_at, ends_at) VALUES ($1, $2, '07:00', '21:00')", [s.id, d]);
    }
    const { rows: [owner] } = await db.query(
      `INSERT INTO staff_users (tenant_id, email, password_hash, name, role, onboarded_at)
       VALUES ($1, $2, 'x', 'ZZ Desk Timing Owner', 'owner', now()) RETURNING *`, [t.id, OWNER]);
    const res = { headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; } };
    await createSession(res, owner);
    const cookie = String(res.headers['set-cookie']).split(';')[0];

    const day = DateTime.now().setZone(t.timezone).plus({ days: 9 }).startOf('day');
    const booking = (name, phone, hour, timing) => call(book, {
      cookie,
      body: {
        name, phone, service: 'single-process-color', stylist: SLUG,
        start: day.set({ hour }).toISO(), ...(timing ? { timing } : {}),
      },
    });
    const visit = async (ref) => (await db.query('SELECT duration_min, breaks FROM appointments WHERE ref = $1', [ref])).rows[0];

    // Typed: 45 on, 60 processing, 15 to finish.
    const typed = await booking('ZZ Desk Timing Typed', '8135550121', 9, { initial: 45, process: 60, complete: 15 });
    assert.equal(typed.status, 201, JSON.stringify(typed.body));
    const a = await visit(typed.body.ref);
    assert.equal(a.duration_min, 120);
    assert.deepEqual(a.breaks, [[45, 60]]);

    // Empty boxes are no timing: the stylist's own figures.
    const own = await booking('ZZ Desk Timing Own', '8135550122', 13, { initial: '', process: '', complete: '' });
    assert.equal(own.status, 201, JSON.stringify(own.body));
    const b = await visit(own.body.ref);
    assert.equal(b.duration_min, 105);
    assert.deepEqual(b.breaks, [[30, 45]]);

    // Processing with nothing after it is refused, and nothing is booked.
    const bad = await booking('ZZ Desk Timing Bad', '8135550123', 16, { initial: 30, process: 45, complete: 0 });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.code, 'BAD_TIMING');
    const { rows: none } = await db.query("SELECT 1 FROM appointments WHERE guest_name = 'ZZ Desk Timing Bad'");
    assert.equal(none.length, 0);
  } finally {
    await cleanup(db);
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});
