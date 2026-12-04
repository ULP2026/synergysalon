/**
 * The tables behind ticket payments (071), and the one rule the database
 * itself keeps: a paid visit is not cancelled, missed, repriced, given other
 * services or handed to another chair until it is refunded. It is a trigger
 * because those changes come from many places (the desk, the guest's own
 * page, Karen, removing a team member, deleting a client), and one that
 * forgot to ask would leave money on a visit that says something else.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { pool } from '../api/_lib/db.js';
import { TICKET_SCHEMA } from '../api/_lib/ticket-schema.js';
import { cleanup, setup, visit } from './ticket-fixtures.js';

const skip = process.env.DATABASE_URL ? false : 'DATABASE_URL is not set';
const flat = (s) => s.replace(/^\s*--.*$/gm, '').replace(/;\s*$/gm, '').replace(/\s+/g, ' ').trim();

test('the migration file and the app say the same thing', () => {
  const file = readFileSync(new URL('../db/migrations/071-ticket-payments.sql', import.meta.url), 'utf8');
  assert.equal(flat(file), flat(TICKET_SCHEMA.join(';\n')));
});

const insert = (f, a, status, extra = {}) => f.db.query(
  `INSERT INTO visit_payments (tenant_id, appointment_id, stylist_id, request_id, method, status, service_cents, tip_cents, arrangement, kept_by)
   VALUES ($1::uuid, $2::uuid, $3::uuid, gen_random_uuid(), $4::text, $5::text, 10000, 0, '{"payType":"commission","stylistPct":50}'::jsonb, $6::text) RETURNING id`,
  [f.t.id, a.id, a.stylist_id, extra.method || 'cash', status, extra.keptBy === undefined ? 'salon' : extra.keptBy]);

test('one live payment a visit, and only a cash or outside payment says who kept it', { skip }, async () => {
  const f = await setup('schema1');
  try {
    const a = await visit(f);
    await insert(f, a, 'failed');
    await insert(f, a, 'paid');
    await assert.rejects(insert(f, a, 'charging'), (e) => e.code === '23505');
    const b = await visit(f);
    await assert.rejects(insert(f, b, 'paid', { keptBy: null }), (e) => e.code === '23514', 'cash with nobody holding it');
    await assert.rejects(insert(f, b, 'paid', { method: 'card', keptBy: 'salon' }), (e) => e.code === '23514', 'a card is held by the app');
    const { rows: [l] } = await f.db.query(
      "SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema = current_schema() AND (table_name, column_name) IN (('cashout_requests', 'from_ledger'), ('holdback_ledger', 'visit_payment_id'), ('staff_users', 'pay_arrangement'))");
    assert.equal(l.n, 3);
  } finally { await cleanup('schema1'); }
});

test('a balance row belongs to a chair or to a person, never both or neither', { skip }, async () => {
  const f = await setup('schema2');
  try {
    const add = (chair, person) => pool().query(
      `INSERT INTO balance_entries (tenant_id, stylist_id, staff_user_id, kind, amount_cents) VALUES ($1::uuid, $2::uuid, $3::uuid, 'staff_pay', 100)`,
      [f.t.id, chair, person]);
    await add(f.chairs.nina.id, null);
    await add(null, f.users.desk.id);
    await assert.rejects(add(null, null), (e) => e.code === '23514');
    await assert.rejects(add(f.chairs.nina.id, f.users.desk.id), (e) => e.code === '23514');
  } finally { await cleanup('schema2'); }
});

test('a paid visit is held as it is until it is refunded', { skip }, async () => {
  const f = await setup('schema3');
  try {
    const a = await visit(f, 'nina', [6000, 4000]);
    const { rows: [p] } = await insert(f, a, 'paid');
    const set = (sql, params = []) => f.db.query(`UPDATE appointments SET ${sql} WHERE id = $1::uuid`, [a.id, ...params]);
    const held = (q) => assert.rejects(q, (e) => e.code === 'SYPAI' && /Refund it first/.test(e.message));
    await held(set("status = 'cancelled'"));
    await held(set("status = 'no_show'"));
    await held(set('price_cents = 1'));
    await held(set('stylist_id = $2::uuid', [f.chairs.rosa.id]));
    await held(set('service_id = $2::uuid', [f.svc.color.id]));
    await held(set("services = '[]'::jsonb"));
    await assert.rejects(f.db.query('DELETE FROM appointments WHERE id = $1::uuid', [a.id]), (e) => ['23503', '23001'].includes(e.code));
    // What does not touch the money still goes through.
    await set('checked_in_at = now()');
    await set("status = 'completed'");
    await set('services = (SELECT jsonb_agg(x || \'{"durationMin": 45}\') FROM jsonb_array_elements(services) x)');
    await f.db.query("UPDATE visit_payments SET status = 'refunded' WHERE id = $1::uuid", [p.id]);
    await set("status = 'cancelled'");
  } finally { await cleanup('schema3'); }
});
