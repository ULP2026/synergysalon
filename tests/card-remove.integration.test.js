/**
 * The client profile's Payments card (RJ for Luis, 2026-12-05): the saved
 * card itself (brand, last 4, expiry and the name on it) and a Remove card
 * button under it.
 *
 *   - GET /api/staff/contacts?id= carries `card`, only when a card is saved.
 *     The name on the card is not kept at saving, so the first look asks
 *     Stripe for it once and keeps it ('' when the card has none).
 *   - PATCH {op: 'removeCard'} detaches the card in Stripe first, so it can
 *     never be charged again, then clears it from the client and from their
 *     visits still to come. Past visits keep theirs: their fee is already
 *     decided, and a detached card simply fails. A Stripe refusal changes
 *     nothing here. Another chair's client is refused, like every change.
 *
 * Through the real handler, with a stand-in Stripe. Rows are zz-card-rm,
 * removed before and after.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { takeTurnsWithCardFixtures } from './card-fixtures-lock.js';

import { createSession } from '../api/_lib/auth.js';
import { pool } from '../api/_lib/db.js';
import { ensureSchema } from '../api/_lib/ensure-schema.js';
import { setStripeTransport } from '../api/_lib/stripe.js';
import contacts from '../api/staff/_routes/contacts.js';

const skip = process.env.DATABASE_URL ? false : 'DATABASE_URL is not set';
takeTurnsWithCardFixtures();

function call(url, cookie, method = 'GET', body) {
  return new Promise((resolve) => {
    const out = {
      statusCode: 200, headers: {},
      status(c) { this.statusCode = c; return this; },
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; return this; },
      end(text) { resolve({ status: this.statusCode, body: text ? JSON.parse(text) : null }); },
    };
    contacts({ method, url, headers: { cookie, host: 'localhost', origin: 'http://localhost' }, body }, out);
  });
}

async function sessionFor(user) {
  const res = { headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; } };
  await createSession(res, user);
  return String(res.headers['set-cookie']).split(';')[0];
}

async function cleanup(db) {
  const zzStylists = "SELECT id FROM stylists WHERE slug IN ('zz-card-rm', 'zz-card-rm-o')";
  const zzUsers = "SELECT id FROM staff_users WHERE email LIKE 'zz-card-rm%'";
  await db.query(`DELETE FROM appointments WHERE ref LIKE 'ZZCRM%' OR stylist_id IN (${zzStylists})`);
  await db.query("DELETE FROM contact_changes WHERE contact_id IN (SELECT id FROM contacts WHERE email LIKE 'zz-card-rm%')");
  await db.query("DELETE FROM contacts WHERE email LIKE 'zz-card-rm%'");
  await db.query(`DELETE FROM stylists WHERE id IN (${zzStylists})`);
  await db.query(`DELETE FROM staff_sessions WHERE user_id IN (${zzUsers})`);
  await db.query("DELETE FROM staff_users WHERE email LIKE 'zz-card-rm%'");
}

async function person(db, t, key, role) {
  return (await db.query(
    `INSERT INTO staff_users (tenant_id, email, password_hash, name, role, onboarded_at)
     VALUES ($1, $2, 'x', $3, $4, now()) RETURNING *`,
    [t.id, `zz-card-rm-${key}@example.com`, `ZZ Card Rm ${key}`, role])).rows[0];
}

async function visit(db, t, stylistId, contactId, ref, hoursFromNow) {
  const start = new Date(Date.now() + hoursFromNow * 3600e3).toISOString();
  await db.query(
    `INSERT INTO appointments (tenant_id, stylist_id, contact_id, ref, starts_at, during, duration_min, buffer_min, status,
                               channel, guest_name, guest_email, card_pm_id, card_brand, card_last4, card_customer_id, service_id, manage_token)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::timestamptz,
             tstzrange($5::timestamptz, $5::timestamptz + interval '30 minutes', '[)'), 30, 0, 'booked',
             'staff', 'ZZ Card Rm', 'zz-card-rm-client@example.com', 'pm_zz_card_rm', 'visa', '4242', 'cus_zz_card_rm',
             (SELECT id FROM services WHERE tenant_id = $1::uuid AND active LIMIT 1), 'tok-' || $4::text)`,
    [t.id, stylistId, contactId, ref, start]);
}

test('Payments shows the saved card and Remove card takes it out of Stripe and the app', { skip }, async () => {
  await ensureSchema();
  const db = pool();
  await cleanup(db);
  const { rows: [t] } = await db.query("SELECT id FROM tenants WHERE slug = 'synergy'");
  const asked = [];
  let refuse = false;
  setStripeTransport(async (method, path) => {
    asked.push(`${method} ${path}`);
    if (refuse) {
      const { StripeError } = await import('../api/_lib/stripe.js');
      throw new StripeError('Stripe is down.', { status: 500 });
    }
    if (method === 'GET' && path === '/payment_methods/pm_zz_card_rm') {
      return { id: 'pm_zz_card_rm', billing_details: { name: 'Luis Lara' }, card: { brand: 'visa', last4: '4242' } };
    }
    if (method === 'POST' && path === '/payment_methods/pm_zz_card_rm/detach') return { id: 'pm_zz_card_rm', customer: null };
    throw new Error(`unexpected Stripe call ${method} ${path}`);
  });
  try {
    const owner = await person(db, t, 'owner', 'owner');
    const other = await person(db, t, 'other', 'stylist');
    const { rows: [st] } = await db.query(
      `INSERT INTO stylists (tenant_id, slug, name, active) VALUES ($1, 'zz-card-rm', 'ZZ Card Rm', true) RETURNING id`, [t.id]);
    await db.query(
      `INSERT INTO stylists (tenant_id, slug, name, staff_user_id, active) VALUES ($1, 'zz-card-rm-o', 'ZZ Card Rm O', $2, true)`,
      [t.id, other.id]);
    const { rows: [c] } = await db.query(
      `INSERT INTO contacts (tenant_id, name, email, phone, source, status, card_on_file, card_pm_id, card_brand, card_last4,
                             card_exp_month, card_exp_year, card_saved_at, card_email, stripe_customer_id)
       VALUES ($1, 'ZZ Card Rm Client', 'zz-card-rm-client@example.com', '', 'test', 'booked', true, 'pm_zz_card_rm',
               'visa', '4242', 8, 2030, now(), 'zz-card-rm-client@example.com', 'cus_zz_card_rm') RETURNING id`, [t.id]);
    await visit(db, t, st.id, c.id, 'ZZCRM1', 48);
    await visit(db, t, st.id, c.id, 'ZZCRM2', -48);
    const cookie = { owner: await sessionFor(owner), other: await sessionFor(other) };

    // The card, with the name Stripe has for it, asked once and kept.
    const first = await call(`/api/staff/contacts?id=${c.id}`, cookie.owner);
    assert.equal(first.status, 200);
    assert.deepEqual(first.body.contact.card, { brand: 'visa', last4: '4242', expMonth: 8, expYear: 2030, name: 'Luis Lara' });
    const again = await call(`/api/staff/contacts?id=${c.id}`, cookie.owner);
    assert.equal(again.body.contact.card.name, 'Luis Lara');
    assert.equal(asked.filter((a) => a.startsWith('GET')).length, 1, 'the name is asked of Stripe only once');

    // Another chair's client: refused, and Stripe is never asked.
    const theirs = await call('/api/staff/contacts', cookie.other, 'PATCH', { id: c.id, op: 'removeCard' });
    assert.equal(theirs.status, 404);
    assert.ok(!asked.some((a) => a.startsWith('POST')));

    // Stripe refuses: nothing changes here.
    refuse = true;
    const down = await call('/api/staff/contacts', cookie.owner, 'PATCH', { id: c.id, op: 'removeCard' });
    assert.equal(down.status, 502);
    assert.equal((await db.query('SELECT card_pm_id FROM contacts WHERE id = $1', [c.id])).rows[0].card_pm_id, 'pm_zz_card_rm');
    refuse = false;

    // Removed: detached in Stripe, gone from the client and the visit to come.
    const done = await call('/api/staff/contacts', cookie.owner, 'PATCH', { id: c.id, op: 'removeCard' });
    assert.equal(done.status, 200);
    assert.deepEqual(done.body, { id: c.id, card: null, cardOnFile: false });
    assert.ok(asked.includes('POST /payment_methods/pm_zz_card_rm/detach'));
    const { rows: [after] } = await db.query(
      `SELECT card_on_file, card_pm_id, card_brand, card_last4, card_exp_month, card_exp_year, card_name, card_email
         FROM contacts WHERE id = $1`, [c.id]);
    assert.deepEqual(after, {
      card_on_file: false, card_pm_id: null, card_brand: null, card_last4: null,
      card_exp_month: null, card_exp_year: null, card_name: null, card_email: null,
    });
    const { rows: visits } = await db.query("SELECT ref, card_pm_id FROM appointments WHERE ref LIKE 'ZZCRM%' ORDER BY ref");
    assert.deepEqual(visits, [{ ref: 'ZZCRM1', card_pm_id: null }, { ref: 'ZZCRM2', card_pm_id: 'pm_zz_card_rm' }]);
    const profile = await call(`/api/staff/contacts?id=${c.id}`, cookie.owner);
    assert.equal(profile.body.contact.card, null);
    assert.equal(profile.body.contact.cardOnFile, false);
    const line = profile.body.activity.find((e) => e.type === 'admin' && e.title === 'Card removed');
    assert.equal(line?.detail, 'Visa •••• 4242', 'the Admin history says which card');

    // Nothing left to remove.
    const twice = await call('/api/staff/contacts', cookie.owner, 'PATCH', { id: c.id, op: 'removeCard' });
    assert.equal(twice.status, 409);
  } finally {
    setStripeTransport(null);
    await cleanup(db);
  }
});
