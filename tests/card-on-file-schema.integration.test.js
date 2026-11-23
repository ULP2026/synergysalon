/**
 * Schema for card on file, fees, splits and booth rent (065).
 *
 * Later work (the policy settings, the split, the holdback ledger) reads
 * these columns, so a typo in one is caught here rather than at the first
 * charge. Skips without a database; the fee test rolls back.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { DateTime } from 'luxon';
import pg from 'pg';

import { createBooking } from '../api/_lib/booking.js';
import { ensureSchema } from '../api/_lib/ensure-schema.js';
import { makeBookable } from './bookable.js';

const url = process.env.DATABASE_URL;
const skip = url ? false : 'DATABASE_URL is not set';
const isLocal = url?.includes('localhost') || url?.includes('127.0.0.1');

const COLUMNS = {
  tenants: ['noshow_policy', 'pay_settings'],
  contacts: ['stripe_customer_id'],
  appointments: ['hold_until', 'checkout_session_id', 'card_pm_id', 'card_brand', 'card_last4',
    'card_saved_at', 'consent_at', 'policy'],
  stylists: ['pay_type', 'stylist_pct', 'rent_cents', 'rent_period', 'rent_starts_on'],
  fee_charges: ['id', 'tenant_id', 'appointment_id', 'stylist_id', 'kind', 'amount_cents', 'status',
    'arrangement', 'flagged_by', 'flagged_via', 'flagged_at', 'decided_by', 'decided_at',
    'payment_intent_id', 'charge_id', 'stripe_fee_cents', 'refunded_cents', 'error'],
  fee_transfers: ['id', 'fee_charge_id', 'kind', 'destination', 'amount_cents', 'transfer_id', 'reversed_cents'],
  holdback_ledger: ['id', 'tenant_id', 'stylist_id', 'owed_to', 'kind', 'period_start', 'amount_cents',
    'fee_charge_id', 'created_at'],
  stripe_events: ['id', 'type', 'received_at'],
};

async function connect() {
  const c = new pg.Client({ connectionString: url, ssl: isLocal ? false : { rejectUnauthorized: false } });
  await c.connect();
  return c;
}

test('ensureSchema creates the card-on-file columns and tables', { skip }, async () => {
  await ensureSchema();
  const c = await connect();
  try {
    for (const [table, cols] of Object.entries(COLUMNS)) {
      const { rows } = await c.query(
        "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1::text",
        [table],
      );
      const have = new Set(rows.map((r) => r.column_name));
      for (const col of cols) assert.ok(have.has(col), `${table}.${col} exists`);
    }
    for (const t of ['fee_charges', 'fee_transfers', 'holdback_ledger', 'stripe_events']) {
      const { rows } = await c.query('SELECT to_regclass($1::text) AS r', [t]);
      assert.ok(rows[0].r, `${t} exists`);
    }
  } finally {
    await c.end();
  }
});

test('a second fee for the same appointment is refused', { skip }, async () => {
  await ensureSchema();
  const c = await connect();
  try {
    await c.query('BEGIN');
    const { rows } = await c.query("SELECT id, timezone FROM tenants WHERE slug = 'synergy'");
    const tenant = rows[0];
    await makeBookable(c, tenant.id, 'tami');
    // Tami on a Tuesday ten weeks out, away from the dates other files book.
    let d = DateTime.now().setZone(tenant.timezone).plus({ days: 70 }).startOf('day');
    while (d.weekday !== 2) d = d.plus({ days: 1 });
    const appt = await createBooking(c, tenant, {
      serviceSlug: 'womens-cut', stylistSlug: 'tami', start: d.set({ hour: 10 }).toISO(),
      channel: 'staff', minLeadMin: 0,
      guestName: 'ZZ COF Fee', guestEmail: 'zz-cof-fee@example.com', guestPhone: '8135550188',
    });
    const fee = () => c.query(
      `INSERT INTO fee_charges (tenant_id, appointment_id, kind, amount_cents)
       VALUES ($1::uuid, $2::uuid, 'no_show', 10000)`,
      [tenant.id, appt.id],
    );
    await fee();
    await assert.rejects(fee(), (err) => err.code === '23505');
  } finally {
    await c.query('ROLLBACK').catch(() => {});
    await c.end();
  }
});
