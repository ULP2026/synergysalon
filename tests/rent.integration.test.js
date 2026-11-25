/**
 * The booth-rent ledger, inside a transaction that is rolled back.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { takeTurnsWithCardFixtures } from './card-fixtures-lock.js';

import pg from 'pg';

import { ensureSchema } from '../api/_lib/ensure-schema.js';
import { accrueRent, ledgerDue, periodStartFor, periodStarts, rentStatement } from '../api/_lib/rent.js';

const url = process.env.DATABASE_URL;
const skip = url ? false : 'DATABASE_URL is not set';
takeTurnsWithCardFixtures();
const isLocal = url?.includes('localhost') || url?.includes('127.0.0.1');

// accruesFrom defaults to the start: a schedule saved on the day it begins.
async function withStylist(period, startsOn, fn, accruesFrom = startsOn) {
  await ensureSchema(); // adds period_end where the table predates it
  const c = new pg.Client({ connectionString: url, ssl: isLocal ? false : { rejectUnauthorized: false } });
  await c.connect();
  try {
    await c.query('BEGIN');
    const { rows: [t] } = await c.query("SELECT id FROM tenants WHERE slug = 'synergy'");
    const { rows: [s] } = await c.query(
      `INSERT INTO stylists (tenant_id, slug, name, active, pay_type, rent_cents, rent_period, rent_starts_on, rent_accrues_from)
       VALUES ($1, 'zz-cof-rent', 'ZZ Rent', true, 'booth_renter', 20000, $2, $3::date, $4::date)
       RETURNING id, tenant_id, pay_type, rent_cents, rent_period, to_char(rent_starts_on, 'YYYY-MM-DD') AS rent_starts_on,
                 to_char(rent_accrues_from, 'YYYY-MM-DD') AS rent_accrues_from`,
      [t.id, period, startsOn, accruesFrom],
    );
    await fn(c, s);
  } finally {
    await c.query('ROLLBACK');
    await c.end();
  }
}
const row = (c, s, owedTo, kind, period, amount) => c.query(
  `INSERT INTO holdback_ledger (tenant_id, stylist_id, owed_to, kind, period_start, amount_cents)
   VALUES ($1, $2, $3, $4, $5::date, $6::int)`, [s.tenant_id, s.id, owedTo, kind, period, amount],
);
const count = async (c, s) => Number((await c.query("SELECT count(*) FROM holdback_ledger WHERE stylist_id = $1 AND kind = 'accrual'", [s.id])).rows[0].count);
const NOW = new Date('2026-11-17T15:00:00Z');

test('weekly accrual is idempotent', { skip }, async () => {
  await withStylist('week', '2026-11-02', async (c, s) => {
    await accrueRent(c, s, NOW);
    assert.equal(await count(c, s), 3);
    await accrueRent(c, s, NOW);
    assert.equal(await count(c, s), 3);
  });
});

test('holdback lowers rent due', { skip }, async () => {
  await withStylist('week', '2026-11-02', async (c, s) => {
    await accrueRent(c, s, NOW);
    await row(c, s, 'salon', 'holdback', '2026-11-02', -9680);
    assert.equal((await ledgerDue(c, s.id, NOW, { carryForward: true })).rentCents, 50320);
  });
});

test('platform debit stays when carry-forward is off', { skip }, async () => {
  await withStylist('week', '2026-11-02', async (c, s) => {
    await accrueRent(c, s, NOW);
    await row(c, s, 'platform', 'refund_fee', '2026-11-02', 160);
    assert.equal((await ledgerDue(c, s.id, NOW, { carryForward: true })).platformCents, 160);
    assert.equal((await ledgerDue(c, s.id, NOW, { carryForward: false })).platformCents, 160);
  });
});

test('monthly period clamps to the last day', { skip }, async () => {
  assert.deepEqual(periodStarts('month', '2026-01-31', new Date('2026-03-31T12:00:00Z')), ['2026-01-31', '2026-02-28', '2026-03-31']);
  await withStylist('month', '2026-01-31', async (c, s) => {
    await accrueRent(c, s, new Date('2026-03-05T12:00:00Z'));
    const { rows } = await c.query("SELECT to_char(period_start, 'YYYY-MM-DD') AS p FROM holdback_ledger WHERE stylist_id = $1 AND kind = 'accrual' ORDER BY period_start", [s.id]);
    assert.deepEqual(rows.map((r) => r.p), ['2026-01-31', '2026-02-28']);
  });
});

test('no periods before the start date, or without a schedule', { skip }, async () => {
  assert.deepEqual(periodStarts('week', '2026-12-01', NOW), []);
  await withStylist('week', '2026-12-01', async (c, s) => {
    await accrueRent(c, s, NOW);
    assert.equal(await count(c, s), 0);
    await accrueRent(c, { ...s, pay_type: 'commission' }, new Date('2026-12-30T00:00:00Z'));
    assert.equal(await count(c, s), 0);
    assert.deepEqual(await ledgerDue(c, s.id, NOW, { carryForward: true }), { rentCents: 0, platformCents: 0 });
  });
});

test('carry forward off leaves last week out', { skip }, async () => {
  await withStylist('week', '2026-11-02', async (c, s) => {
    await accrueRent(c, s, NOW);
    assert.equal((await ledgerDue(c, s.id, NOW, { carryForward: true })).rentCents, 60000);
    assert.equal((await ledgerDue(c, s.id, NOW, { carryForward: false })).rentCents, 20000);
    await row(c, s, 'salon', 'holdback', '2026-11-16', -30000);
    assert.equal((await ledgerDue(c, s.id, NOW, { carryForward: false })).rentCents, 0);
  });
});

test('rentStatement shows owed and withheld by period', { skip }, async () => {
  await withStylist('week', '2026-11-02', async (c, s) => {
    await accrueRent(c, s, NOW);
    await row(c, s, 'salon', 'holdback', '2026-11-02', -9680);
    await row(c, s, 'salon', 'restore', '2026-11-02', 1000);
    const st = await rentStatement(c, s.id, NOW);
    assert.deepEqual(st.periods, [
      { periodStart: '2026-11-16', owedCents: 20000, withheldCents: 0 },
      { periodStart: '2026-11-09', owedCents: 20000, withheldCents: 0 },
      { periodStart: '2026-11-02', owedCents: 20000, withheldCents: 8680 },
    ]);
    assert.equal(st.dueCents, 51320);
  });
});

test('rent paid outside the app lowers rent due, carried forward or not', { skip }, async () => {
  await withStylist('week', '2026-11-02', async (c, s) => {
    await accrueRent(c, s, NOW);
    await row(c, s, 'salon', 'payment', '2026-11-16', -5000);
    assert.equal((await ledgerDue(c, s.id, NOW, { carryForward: true })).rentCents, 55000);
    assert.equal((await ledgerDue(c, s.id, NOW, { carryForward: false })).rentCents, 15000);
  });
});

test('a negative adjustment lowers rent due, carried forward or not', { skip }, async () => {
  await withStylist('week', '2026-11-02', async (c, s) => {
    await accrueRent(c, s, NOW);
    await row(c, s, 'salon', 'adjustment', '2026-11-16', -3000);
    assert.equal((await ledgerDue(c, s.id, NOW, { carryForward: true })).rentCents, 57000);
    assert.equal((await ledgerDue(c, s.id, NOW, { carryForward: false })).rentCents, 17000);
  });
});

const sums = (st) => ({
  owed: st.periods.reduce((n, p) => n + p.owedCents, 0),
  withheld: st.periods.reduce((n, p) => n + p.withheldCents, 0),
});

test('rentStatement reconciles with the amount due after a payment and an adjustment', { skip }, async () => {
  await withStylist('week', '2026-11-02', async (c, s) => {
    await accrueRent(c, s, NOW);
    await row(c, s, 'salon', 'holdback', '2026-11-02', -9680);
    await row(c, s, 'salon', 'payment', '2026-11-09', -5000);
    await row(c, s, 'salon', 'adjustment', '2026-11-16', -3000);
    await row(c, s, 'salon', 'adjustment', '2026-11-16', 700); // a correction upward
    const st = await rentStatement(c, s.id, NOW, { carryForward: true });
    assert.deepEqual(st.periods, [
      { periodStart: '2026-11-16', owedCents: 20000, withheldCents: 2300 },
      { periodStart: '2026-11-09', owedCents: 20000, withheldCents: 5000 },
      { periodStart: '2026-11-02', owedCents: 20000, withheldCents: 9680 },
    ]);
    const { owed, withheld } = sums(st);
    assert.equal(st.otherCents, 0);
    assert.equal(Math.max(0, owed - withheld + st.otherCents), st.dueCents);
    assert.equal(st.dueCents, 60000 - 9680 - 5000 - 2300);
  });
});

test('a payment with no period is in otherCents and the statement still reconciles', { skip }, async () => {
  await withStylist('week', '2026-11-02', async (c, s) => {
    await accrueRent(c, s, NOW);
    await row(c, s, 'salon', 'payment', null, -7000);
    await row(c, s, 'salon', 'payment', '2026-11-09', -1000);
    const st = await rentStatement(c, s.id, NOW, { carryForward: true });
    assert.equal(st.otherCents, -7000);
    const { owed, withheld } = sums(st);
    assert.equal(Math.max(0, owed - withheld + st.otherCents), st.dueCents);
    assert.equal(st.dueCents, 52000);
    assert.equal(st.balanceCents, 52000);
  });
});

test('an overpayment is a negative balance and nothing due', { skip }, async () => {
  await withStylist('week', '2026-11-02', async (c, s) => {
    await accrueRent(c, s, NOW);
    await row(c, s, 'salon', 'payment', '2026-11-16', -65000);
    const st = await rentStatement(c, s.id, NOW, { carryForward: true });
    assert.equal(st.balanceCents, -5000);
    assert.equal(st.dueCents, 0);
  });
});

test('carry forward off: the statement names the current period and reconciles with it', { skip }, async () => {
  await withStylist('week', '2026-11-02', async (c, s) => {
    await accrueRent(c, s, NOW);
    await row(c, s, 'salon', 'payment', '2026-11-09', -5000);
    await row(c, s, 'salon', 'payment', '2026-11-16', -4000);
    const st = await rentStatement(c, s.id, NOW, { carryForward: false });
    assert.equal(st.currentPeriodStart, '2026-11-16');
    const cur = st.periods.find((p) => p.periodStart === st.currentPeriodStart);
    assert.equal(Math.max(0, cur.owedCents - cur.withheldCents), st.dueCents);
    assert.equal(st.dueCents, 16000);
  });
});

const accruals = async (c, s) => (await c.query(
  "SELECT to_char(period_start, 'YYYY-MM-DD') AS p, to_char(period_end, 'YYYY-MM-DD') AS e FROM holdback_ledger WHERE stylist_id = $1 AND kind = 'accrual' ORDER BY period_start", [s.id],
)).rows;
const reschedule = async (c, s, period, startsOn) => {
  await c.query('UPDATE stylists SET rent_period = $2, rent_starts_on = $3::date WHERE id = $1', [s.id, period, startsOn]);
  return { ...s, rent_period: period, rent_starts_on: startsOn };
};

test('a new start date never re-charges accrued days', { skip }, async () => {
  await withStylist('week', '2026-11-02', async (c, s) => {
    await accrueRent(c, s, NOW);
    let rows = await accruals(c, s);
    assert.deepEqual(rows.map((r) => r.p), ['2026-11-02', '2026-11-09', '2026-11-16']);
    assert.equal(rows.at(-1).e, '2026-11-23');
    const moved = await reschedule(c, s, 'week', '2026-11-04');
    await accrueRent(c, moved, new Date('2026-11-26T15:00:00Z'));
    rows = await accruals(c, s);
    assert.deepEqual(rows.slice(3).map((r) => r.p), ['2026-11-25']);
    assert.equal(rows.at(-1).e, '2026-12-02');
  });
});

test('week to month charges no day twice', { skip }, async () => {
  await withStylist('week', '2026-11-02', async (c, s) => {
    await accrueRent(c, s, NOW);
    const moved = await reschedule(c, s, 'month', '2026-11-02');
    await accrueRent(c, moved, new Date('2026-12-05T15:00:00Z'));
    const rows = (await accruals(c, s)).slice(3);
    assert.deepEqual(rows, [{ p: '2026-12-02', e: '2027-01-02' }]);
  });
});

test('month to week charges no day twice', { skip }, async () => {
  await withStylist('month', '2026-11-02', async (c, s) => {
    await accrueRent(c, s, new Date('2026-11-10T15:00:00Z'));
    assert.deepEqual(await accruals(c, s), [{ p: '2026-11-02', e: '2026-12-02' }]);
    const moved = await reschedule(c, s, 'week', '2026-11-02');
    await accrueRent(c, moved, new Date('2026-12-10T15:00:00Z'));
    assert.deepEqual((await accruals(c, s)).slice(1).map((r) => r.p), ['2026-12-07']);
  });
});

test('an accrual without its end is refused by the database', { skip }, async () => {
  await withStylist('week', '2026-11-02', async (c, s) => {
    await assert.rejects(row(c, s, 'salon', 'accrual', '2026-11-02', 20000), (err) => err.code === '23514');
  });
});

test('a start date typed in the past creates no back rent', { skip }, async () => {
  // Saved on Nov 17 with a start of March 2024: only the week holding Nov 17
  // (anchored on the Friday the start fell on) is owed, not 89 weeks.
  await withStylist('week', '2024-03-01', async (c, s) => {
    await accrueRent(c, s, NOW);
    assert.deepEqual(await accruals(c, s), [{ p: '2026-11-13', e: '2026-11-20' }]);
    assert.equal((await ledgerDue(c, s.id, NOW, { carryForward: true })).rentCents, 20000);
  }, '2026-11-17');
});

test('monthly: a past start only fixes the day of the month', { skip }, async () => {
  await withStylist('month', '2025-01-31', async (c, s) => {
    await accrueRent(c, s, new Date('2026-12-05T12:00:00Z'));
    assert.deepEqual((await accruals(c, s)).map((r) => r.p), ['2026-11-30']);
  }, '2026-12-01');
});

test('a future start still waits for the start', { skip }, async () => {
  await withStylist('week', '2026-11-20', async (c, s) => {
    await accrueRent(c, s, NOW);
    assert.equal(await count(c, s), 0);
    await accrueRent(c, s, new Date('2026-11-21T15:00:00Z'));
    assert.deepEqual((await accruals(c, s)).map((r) => r.p), ['2026-11-20']);
  }, '2026-11-15');
});

test('renter, then commission, then renter again with the old start: no rent for the commission months', { skip }, async () => {
  await withStylist('week', '2026-11-02', async (c, s) => {
    await accrueRent(c, s, NOW);
    assert.equal(await count(c, s), 3);
    await c.query("UPDATE stylists SET pay_type = 'commission' WHERE id = $1", [s.id]);
    await accrueRent(c, { ...s, pay_type: 'commission' }, new Date('2027-01-20T15:00:00Z'));
    assert.equal(await count(c, s), 3);
    // Back to renting on Feb 10 with the original Nov 2 start (saving it stamps the day).
    const back = { ...s, rent_accrues_from: '2027-02-10' };
    await c.query("UPDATE stylists SET pay_type = 'booth_renter', rent_accrues_from = '2027-02-10' WHERE id = $1", [s.id]);
    await accrueRent(c, back, new Date('2027-02-10T15:00:00Z'));
    assert.deepEqual((await accruals(c, s)).slice(3), [{ p: '2027-02-08', e: '2027-02-15' }]);
  });
});

test('no accrual for a renter whose start of accrual was never recorded', { skip }, async () => {
  // Only saving the arrangement records it; a row set up any other way owes
  // nothing rather than everything back to its start date.
  await withStylist('week', '2026-11-02', async (c, s) => {
    await accrueRent(c, { ...s, rent_accrues_from: null }, NOW);
    const { rent_accrues_from: _, ...without } = s;
    await accrueRent(c, without, NOW);
    assert.equal(await count(c, s), 0);
  });
});

test('a renter switched to commission owes no rent, history stays', { skip }, async () => {
  await withStylist('week', '2026-11-02', async (c, s) => {
    await accrueRent(c, s, NOW);
    await row(c, s, 'platform', 'refund_fee', '2026-11-02', 160);
    await c.query("UPDATE stylists SET pay_type = 'commission' WHERE id = $1", [s.id]);
    assert.deepEqual(await ledgerDue(c, s.id, NOW, { carryForward: true }), { rentCents: 0, platformCents: 160 });
    assert.equal(await count(c, s), 3);
  });
});

test('periodStartFor and non-UTC zones', () => {
  const s = { pay_type: 'booth_renter', rent_period: 'week', rent_starts_on: '2026-11-02' };
  const m = new Date('2026-11-16T03:00:00Z'); // still Sunday Nov 15 in New York
  assert.equal(periodStartFor(s, m, { timeZone: 'America/New_York' }), '2026-11-09');
  assert.equal(periodStartFor(s, m), '2026-11-16');
  assert.deepEqual(periodStarts('week', '2026-11-02', m, { timeZone: 'America/New_York' }), ['2026-11-02', '2026-11-09']);
  assert.equal(periodStartFor(s, new Date('2026-10-20T12:00:00Z')), '2026-10-20');
  assert.equal(periodStartFor({ pay_type: 'commission' }, new Date('2026-10-20T12:00:00Z')), '2026-10-20');
});
