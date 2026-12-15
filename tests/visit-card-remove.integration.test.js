/**
 * Remove a card a client saved on a visit (Boss, 2026-12-15: the live test
 * card ••5389 sits on ULP TEST's no-show visit, and the profile's Remove card
 * handled only the client's own card).
 *
 *   - PATCH {op: 'removeVisitCard', last4} detaches the card the profile
 *     shows in Stripe first, then takes it off every visit of that client
 *     that carries it, past or to come. Brand and last 4 stay on the visit as
 *     the record of what was used; nothing can charge it without its id.
 *   - A fee still waiting for a decision (or failed, or charging) keeps its
 *     card: refused until it is decided. A refunded one does not.
 *   - Stripe refusing changes nothing; another chair's client is refused; a
 *     card other than the one shown is refused.
 *
 * Through the real handler, with a stand-in Stripe. Rows are zz-vcard-rm,
 * removed before and after.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { takeTurnsWithCardFixtures } from './card-fixtures-lock.js';

import { createSession } from '../api/_lib/auth.js';
import { pool } from '../api/_lib/db.js';
import { ensureSchema } from '../api/_lib/ensure-schema.js';
import { StripeError, setStripeTransport } from '../api/_lib/stripe.js';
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
  const chairs = "SELECT id FROM stylists WHERE slug IN ('zz-vcard-rm', 'zz-vcard-rm-o')";
  const users = "SELECT id FROM staff_users WHERE email LIKE 'zz-vcard-rm%'";
  await db.query(`DELETE FROM fee_charges WHERE appointment_id IN (SELECT id FROM appointments WHERE ref LIKE 'ZZVCR%')`);
  await db.query(`DELETE FROM appointments WHERE ref LIKE 'ZZVCR%' OR stylist_id IN (${chairs})`);
  await db.query("DELETE FROM contact_changes WHERE contact_id IN (SELECT id FROM contacts WHERE email LIKE 'zz-vcard-rm%')");
  await db.query("DELETE FROM contacts WHERE email LIKE 'zz-vcard-rm%'");
  await db.query(`DELETE FROM stylists WHERE id IN (${chairs})`);
  await db.query(`DELETE FROM staff_sessions WHERE user_id IN (${users})`);
  await db.query("DELETE FROM staff_users WHERE email LIKE 'zz-vcard-rm%'");
}

const person = async (db, t, key, role) => (await db.query(
  `INSERT INTO staff_users (tenant_id, email, password_hash, name, role, onboarded_at)
   VALUES ($1, $2, 'x', $3, $4, now()) RETURNING *`,
  [t.id, `zz-vcard-rm-${key}@example.com`, `ZZ Vcard ${key}`, role])).rows[0];

const visit = async (db, t, stylistId, contactId, ref, hours, { status = 'booked', last4 = '5389' } = {}) => (await db.query(
  `INSERT INTO appointments (tenant_id, stylist_id, contact_id, ref, starts_at, during, duration_min, buffer_min, status,
                             channel, guest_name, guest_email, card_pm_id, card_brand, card_last4, card_customer_id, service_id, manage_token)
   VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::timestamptz,
           tstzrange($5::timestamptz, $5::timestamptz + interval '30 minutes', '[)'), 30, 0, $6,
           'online', 'ZZ Vcard', 'zz-vcard-rm-client@example.com', 'pm_zz_vc_' || $7::text, 'mastercard', $7::text, 'cus_zz_vc',
           (SELECT id FROM services WHERE tenant_id = $1::uuid AND active LIMIT 1), 'tok-' || $4::text) RETURNING id`,
  [t.id, stylistId, contactId, ref, new Date(Date.now() + hours * 3600e3).toISOString(), status, last4])).rows[0].id;

test('a card saved on a visit can be removed from the profile, out of Stripe and off their visits', { skip }, async () => {
  await ensureSchema();
  const db = pool();
  await cleanup(db);
  const { rows: [t] } = await db.query("SELECT id FROM tenants WHERE slug = 'synergy'");
  const detached = [];
  let refuse = false;
  setStripeTransport(async (method, path) => {
    const m = /^\/payment_methods\/(pm_zz_vc_\d+)(\/detach)?$/.exec(path);
    if (method === 'GET' && m) return { id: m[1], billing_details: { name: null } };
    if (method === 'POST' && m?.[2]) {
      if (refuse) throw new StripeError('Stripe is down.', { status: 500 });
      detached.push(m[1]);
      return { id: m[1], customer: null };
    }
    throw new Error(`unexpected Stripe call ${method} ${path}`);
  });
  try {
    const owner = await person(db, t, 'owner', 'owner');
    const other = await person(db, t, 'other', 'stylist');
    const { rows: [st] } = await db.query(
      "INSERT INTO stylists (tenant_id, slug, name, active) VALUES ($1, 'zz-vcard-rm', 'ZZ Vcard', true) RETURNING id", [t.id]);
    await db.query(
      "INSERT INTO stylists (tenant_id, slug, name, staff_user_id, active) VALUES ($1, 'zz-vcard-rm-o', 'ZZ Vcard O', $2, true)", [t.id, other.id]);
    const { rows: [c] } = await db.query(
      `INSERT INTO contacts (tenant_id, name, email, phone, source, status, card_on_file)
       VALUES ($1, 'ZZ Vcard Client', 'zz-vcard-rm-client@example.com', '', 'test', 'booked', true) RETURNING id`, [t.id]);
    const missed = await visit(db, t, st.id, c.id, 'ZZVCR1', -72, { status: 'no_show' });
    await visit(db, t, st.id, c.id, 'ZZVCR2', -96, { last4: '1111' });
    const coming = await visit(db, t, st.id, c.id, 'ZZVCR3', 72);
    // Marked a no-show and done two days ago: the profile dates both by updated_at.
    const markedAt = new Date(Date.now() - 48 * 3600e3).toISOString();
    const did = await visit(db, t, st.id, c.id, 'ZZVCR4', -120, { status: 'completed' });
    await db.query('UPDATE appointments SET updated_at = $2 WHERE id = ANY($1::uuid[])', [[missed, did], markedAt]);
    const cookie = { owner: await sessionFor(owner), other: await sessionFor(other) };
    const remove = (who, last4 = '5389') => call('/api/staff/contacts', cookie[who], 'PATCH', { id: c.id, op: 'removeVisitCard', last4 });
    const pm = async (ref) => (await db.query(
      'SELECT card_pm_id, card_customer_id, card_brand, card_last4, status FROM appointments WHERE ref = $1', [ref])).rows[0];

    assert.equal((await call(`/api/staff/contacts?id=${c.id}`, cookie.owner)).body.contact.visitCard.last4, '5389');

    assert.equal((await remove('other')).status, 404, "another chair's client");
    const wrong = await remove('owner', '4242');
    assert.deepEqual([wrong.status, wrong.body.code], [409, 'CARD_CHANGED']);

    // A fee waiting on that card keeps it.
    const { rows: [fee] } = await db.query(
      `INSERT INTO fee_charges (tenant_id, appointment_id, stylist_id, kind, amount_cents, status)
       VALUES ($1, $2, $3, 'no_show', 100, 'pending_review') RETURNING id`, [t.id, missed, st.id]);
    const waiting = await remove('owner');
    assert.deepEqual([waiting.status, waiting.body.code], [409, 'FEE_WAITING']);
    assert.deepEqual(detached, [], 'Stripe not asked');
    await db.query("UPDATE fee_charges SET status = 'refunded', refunded_cents = 100 WHERE id = $1", [fee.id]);

    // Stripe refuses: nothing changes.
    refuse = true;
    assert.equal((await remove('owner')).status, 502);
    assert.equal((await pm('ZZVCR1')).card_pm_id, 'pm_zz_vc_5389');
    refuse = false;

    const done = await remove('owner');
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.deepEqual(detached, ['pm_zz_vc_5389']);
    // Their other card, on an older visit, is the one shown now.
    assert.equal(done.body.visitCard.last4, '1111');
    assert.equal(done.body.cardOnFile, false);
    assert.ok(!JSON.stringify(done.body).includes('pm_zz'), "Stripe's id never reaches the browser");
    assert.deepEqual(await pm('ZZVCR1'),
      { card_pm_id: null, card_customer_id: null, card_brand: 'mastercard', card_last4: '5389', status: 'no_show' });
    const after = await pm('ZZVCR3');
    assert.deepEqual([after.card_pm_id, after.status], [null, 'booked'], 'their visit to come is kept');
    assert.equal((await pm('ZZVCR2')).card_pm_id, 'pm_zz_vc_1111', 'another card is left alone');
    assert.ok(coming);

    const profile = await call(`/api/staff/contacts?id=${c.id}`, cookie.owner);
    assert.equal(profile.body.contact.visitCard.last4, '1111');
    assert.equal(profile.body.activity.find((e) => e.type === 'admin' && e.title === 'Card removed')?.detail, 'Mastercard •••• 5389');

    for (const [title, ref] of [['No Show', 'ZZVCR1'], ['Marked as done', 'ZZVCR4']]) {
      assert.equal((await pm(ref)).card_pm_id, null, `${ref} carried the card`);
      const line = profile.body.activity.find((e) => e.title === title && e.ref === ref);
      assert.equal(new Date(line.at).toISOString(), markedAt, `${title} keeps the time it was marked`);
    }

    assert.equal((await remove('owner', '1111')).body.visitCard, null);
    assert.deepEqual((await remove('owner', '1111')).body.code, 'NO_CARD');
  } finally {
    setStripeTransport(null);
    await cleanup(db);
  }
});
