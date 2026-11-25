/**
 * Schema for card on file, fees, splits and booth rent (065).
 *
 * Later work (the policy settings, the split, the holdback ledger) reads
 * these columns, so a typo in one is caught here rather than at the first
 * charge. Skips without a database; the fee test rolls back.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { takeTurnsWithCardFixtures } from './card-fixtures-lock.js';

import { DateTime } from 'luxon';
import pg from 'pg';

import { createBooking } from '../api/_lib/booking.js';
import { ensureSchema } from '../api/_lib/ensure-schema.js';
import { makeBookable } from './bookable.js';

const url = process.env.DATABASE_URL;
const skip = url ? false : 'DATABASE_URL is not set';
takeTurnsWithCardFixtures();
const isLocal = url?.includes('localhost') || url?.includes('127.0.0.1');

const COLUMNS = {
  tenants: ['noshow_policy', 'pay_settings'],
  contacts: ['stripe_customer_id'],
  appointments: ['hold_until', 'checkout_session_id', 'card_pm_id', 'card_brand', 'card_last4',
    'card_saved_at', 'consent_at', 'policy', 'card_customer_id', 'card_link_sent_at'],
  stylists: ['pay_type', 'stylist_pct', 'rent_cents', 'rent_period', 'rent_starts_on', 'rent_accrues_from'],
  fee_charges: ['id', 'tenant_id', 'appointment_id', 'stylist_id', 'kind', 'amount_cents', 'status',
    'arrangement', 'flagged_by', 'flagged_via', 'flagged_at', 'decided_by', 'decided_at',
    'payment_intent_id', 'charge_id', 'stripe_fee_cents', 'refunded_cents', 'error', 'attempts',
    'charged_at', 'dispute_fee_cents', 'dispute_fee_payer', 'refund_target_cents', 'paid_alert_pi'],
  fee_transfers: ['id', 'fee_charge_id', 'kind', 'destination', 'amount_cents', 'transfer_id', 'reversed_cents', 'send_error',
    'send_unknown', 'send_key', 'resend_n', 'send_started_at', 'send_mismatch', 'mismatch_alerted_at',
    'send_tried_at', 'reverse_settled_cents', 'reverse_refused_cents', 'reverse_error', 'reverse_alerted_at'],
  holdback_ledger: ['id', 'tenant_id', 'stylist_id', 'owed_to', 'kind', 'period_start', 'period_end', 'amount_cents',
    'fee_charge_id', 'created_at'],
  stripe_events: ['id', 'type', 'received_at', 'processed_at'],
};

// Named so later work and this test can find them; the CHECKs by their definition.
const CONSTRAINTS = {
  holdback_ledger_kind_check: ['payment', 'adjustment', 'dispute_fee'],
  holdback_ledger_accrual_period_check: ['period_end'],
  holdback_ledger_sign_check: ['payment', 'dispute_fee'],
};
const INDEXES = ['holdback_ledger_holdback_once', 'fee_charges_payment_intent_once', 'holdback_ledger_payoff_once'];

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
    for (const [name, words] of Object.entries(CONSTRAINTS)) {
      const { rows } = await c.query('SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = $1::text', [name]);
      assert.equal(rows.length, 1, `${name} exists`);
      for (const w of words) assert.ok(rows[0].d.includes(w), `${name} mentions ${w}: ${rows[0].d}`);
    }
    for (const name of INDEXES) {
      const { rows } = await c.query('SELECT indexdef FROM pg_indexes WHERE indexname = $1::text', [name]);
      assert.equal(rows.length, 1, `${name} exists`);
      assert.match(rows[0].indexdef, /UNIQUE/);
    }
    const { rows: [dest] } = await c.query(
      "SELECT is_nullable FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'fee_transfers' AND column_name = 'destination'",
    );
    assert.equal(dest.is_nullable, 'YES', 'a decided share can be stored before it is sent');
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

test('the ledger and fee rows enforce what later work relies on', { skip }, async () => {
  await ensureSchema();
  const c = await connect();
  // Each refusal runs in a savepoint so the rest of the test can carry on.
  const refused = async (sql, params, code) => {
    await c.query('SAVEPOINT s');
    await assert.rejects(c.query(sql, params), (err) => err.code === code, sql);
    await c.query('ROLLBACK TO SAVEPOINT s');
  };
  try {
    await c.query('BEGIN');
    const { rows: [tenant] } = await c.query("SELECT id, timezone FROM tenants WHERE slug = 'synergy'");
    const { rows: [st] } = await c.query(
      "INSERT INTO stylists (tenant_id, slug, name, active) VALUES ($1::uuid, 'zz-cof-schema', 'ZZ COF Schema', true) RETURNING id",
      [tenant.id],
    );
    const ledger = `INSERT INTO holdback_ledger (tenant_id, stylist_id, owed_to, kind, period_start, period_end, amount_cents, fee_charge_id)
                    VALUES ($1::uuid, $2::uuid, $3::text, $4::text, $5::date, $6::date, $7::int, $8::uuid)`;
    const at = (owedTo, kind, amount, extra = {}) => [tenant.id, st.id, owedTo, kind, extra.p ?? '2026-11-02', extra.e ?? null, amount, extra.fee ?? null];

    // The new kinds: rent paid outside the app, a signed correction, a dispute fee.
    await c.query(ledger, at('salon', 'payment', -5000));
    await c.query(ledger, at('salon', 'adjustment', 1200));
    await c.query(ledger, at('salon', 'adjustment', -1200));
    await c.query(ledger, at('platform', 'dispute_fee', 1500));
    await refused(ledger, at('salon', 'payment', 5000), '23514');
    await refused(ledger, at('platform', 'payment', -5000), '23514');
    await refused(ledger, at('platform', 'dispute_fee', -1500), '23514');
    await refused(ledger, at('salon', 'gift', 100), '23514');

    // An accrual always says where it ends.
    await refused(ledger, at('salon', 'accrual', 20000), '23514');
    await c.query(ledger, at('salon', 'accrual', 20000, { e: '2026-11-09' }));

    // One fee charge, one holdback; one Stripe payment, one fee charge.
    await makeBookable(c, tenant.id, 'tami');
    let d = DateTime.now().setZone(tenant.timezone).plus({ days: 77 }).startOf('day');
    while (d.weekday !== 2) d = d.plus({ days: 1 });
    const book = (hour, email) => createBooking(c, tenant, {
      serviceSlug: 'womens-cut', stylistSlug: 'tami', start: d.set({ hour }).toISO(),
      channel: 'staff', minLeadMin: 0, guestName: 'ZZ COF Schema', guestEmail: email, guestPhone: '8135550189',
    });
    const a1 = await book(10, 'zz-cof-schema1@example.com');
    const a2 = await book(13, 'zz-cof-schema2@example.com');
    const fee = (appt, pi) => c.query(
      `INSERT INTO fee_charges (tenant_id, appointment_id, kind, amount_cents, payment_intent_id)
       VALUES ($1::uuid, $2::uuid, 'no_show', 10000, $3::text) RETURNING id, attempts`, [tenant.id, appt.id, pi],
    );
    const { rows: [f1] } = await fee(a1, 'pi_zzcof_schema');
    assert.equal(f1.attempts, 0);
    await refused(`INSERT INTO fee_charges (tenant_id, appointment_id, kind, amount_cents, payment_intent_id)
                   VALUES ($1::uuid, $2::uuid, 'no_show', 10000, 'pi_zzcof_schema')`, [tenant.id, a2.id], '23505');
    await fee(a2, null);
    await c.query(ledger, at('salon', 'holdback', -3000, { fee: f1.id }));
    await refused(ledger, at('salon', 'holdback', -1000, { fee: f1.id }), '23505');
    await c.query(ledger, at('salon', 'restore', 1000, { fee: f1.id }));

    // A share decided but not yet sent has no destination yet.
    await c.query("INSERT INTO fee_transfers (fee_charge_id, kind, amount_cents) VALUES ($1::uuid, 'stylist', 5680)", [f1.id]);
  } finally {
    await c.query('ROLLBACK').catch(() => {});
    await c.end();
  }
});
