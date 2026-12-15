/**
 * A card saved on a website visit shows on the client's profile (asked for
 * 2026-12-11, RJ: "When I added the card why it not save?"). A website card
 * is written onto the client only when the booking owns the contact
 * (card-hold.js, ownsContact); otherwise it stays on the visit, and the
 * profile said nothing. contactDetail now names the soonest visit still to
 * come that carries a card (`visitCard`), without changing whose card it is:
 * the contact's own card fields are untouched.
 *
 * Against the local test database inside a transaction it rolls back. ZZ rows.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import pg from 'pg';

import { contactDetail, fillVisitCardName } from '../api/staff/_routes/contacts.js';

const url = process.env.DATABASE_URL;
const skip = url ? false : 'DATABASE_URL is not set';
const isLocal = url?.includes('localhost') || url?.includes('127.0.0.1');

test('a card saved on an upcoming visit shows on the profile, the client untouched', { skip }, async () => {
  const c = new pg.Client({ connectionString: url, ssl: isLocal ? false : { rejectUnauthorized: false } });
  await c.connect();
  try {
    await c.query('BEGIN');
    const { rows: t } = await c.query("SELECT id FROM tenants WHERE slug = 'synergy'");
    const tenant = t[0].id;
    const { rows: s } = await c.query(
      `INSERT INTO stylists (tenant_id, name, slug, active) VALUES ($1, 'ZZ Card Stylist', 'zz-card-stylist', true) RETURNING id`,
      [tenant],
    );
    const stylist = s[0].id;
    const { rows: v } = await c.query('SELECT id FROM services WHERE tenant_id = $1 AND active LIMIT 1', [tenant]);
    const service = v[0].id;
    const { rows: ct } = await c.query(
      `INSERT INTO contacts (tenant_id, name, email, source) VALUES ($1, 'ZZ Visit Card', 'zz-visit-card@example.com', 'Website') RETURNING id`,
      [tenant],
    );
    const id = ct[0].id;

    const visit = async (days, { status = 'booked', last4 = null, brand = 'mastercard' } = {}) => {
      const { rows } = await c.query(
        `INSERT INTO appointments (tenant_id, contact_id, stylist_id, service_id, starts_at, duration_min, during, status, channel,
                                   card_pm_id, card_brand, card_last4, ref, guest_name, guest_email, manage_token)
         VALUES ($1, $2, $3, $4, date_trunc('hour', now()) + make_interval(days => $5::int), 60,
                 tstzrange(date_trunc('hour', now()) + make_interval(days => $5::int),
                           date_trunc('hour', now()) + make_interval(days => $5::int) + interval '60 minutes'),
                 $6, 'online', $7, $8, $9, 'ZZVC' || $10::text, 'ZZ Visit Card', 'zz-visit-card@example.com', 'tok-zzvc' || $10::text)
         RETURNING id, starts_at`,
        [tenant, id, stylist, service, days, status, last4 ? `pm_zz_${last4}` : null, last4 ? brand : null, last4, String(days + 100)],
      );
      return rows[0];
    };

    // No visit with a card: nothing to say.
    let d = await contactDetail(tenant, id, c);
    assert.equal(d.contact.visitCard, null);

    // A card the client put on any visit shows, even one already past (RJ,
    // 2026-12-15: ULP TEST's no-show visit had ••5389 and the profile said
    // nothing): with nothing to come, the newest visit that carries one.
    await visit(-3, { last4: '1111' });
    d = await contactDetail(tenant, id, c);
    assert.equal(d.contact.visitCard.last4, '1111');
    assert.equal(d.contact.visitCard.upcoming, false);
    const cancelled = await visit(2, { status: 'cancelled', last4: '2222' });
    d = await contactDetail(tenant, id, c);
    assert.equal(d.contact.visitCard.last4, '2222');
    assert.equal(d.contact.visitCard.upcoming, false);
    assert.equal(d.contact.visitCard.startsAt, new Date(cancelled.starts_at).toISOString());

    // A booked visit still to come comes first: the soonest of them.
    const later = await visit(9, { last4: '3333', brand: 'visa' });
    const soon = await visit(4, { last4: '5389' });
    d = await contactDetail(tenant, id, c);
    assert.deepEqual(d.contact.visitCard,
      { startsAt: new Date(soon.starts_at).toISOString(), brand: 'mastercard', last4: '5389', upcoming: true, name: null });
    assert.ok(later);
    // The Stripe id rides along for the name, never in the answer.
    assert.equal(d.contact.visitCard.pm, 'pm_zz_5389');
    assert.ok(!JSON.stringify(d.contact.visitCard).includes('pm_zz'));

    // Whose card it is has not changed: the client still has none of their own.
    assert.equal(d.contact.card, null);
    const { rows: own } = await c.query('SELECT card_pm_id, card_last4 FROM contacts WHERE id = $1', [id]);
    assert.deepEqual(own[0], { card_pm_id: null, card_last4: null });

    // A stylist who sees only another chair is not told about it.
    const { rows: other } = await c.query(
      `INSERT INTO stylists (tenant_id, name, slug, active) VALUES ($1, 'ZZ Other Chair', 'zz-other-chair', true) RETURNING id`,
      [tenant],
    );
    d = await contactDetail(tenant, id, c, [other[0].id]);
    assert.equal(d.contact.visitCard, null);

    // Once the client has a card of their own, that is the card shown.
    await c.query(
      `UPDATE contacts SET card_pm_id = 'pm_zz_own', card_brand = 'visa', card_last4 = '4242' WHERE id = $1`,
      [id],
    );
    d = await contactDetail(tenant, id, c);
    assert.equal(d.contact.card.last4, '4242');
    assert.equal(d.contact.visitCard, null);
  } finally {
    await c.query('ROLLBACK');
    await c.end();
  }
});

test('the name on a visit card is read from Stripe once, and never stops the profile', async () => {
  let asked = 0;
  const read = async (pm) => { asked += 1; return { id: pm, billing_details: { name: '  ZZ Card Holder ' } }; };
  const vc = { last4: '5389', name: null };
  Object.defineProperty(vc, 'pm', { value: 'pm_zz_name_1', enumerable: false });
  await fillVisitCardName(vc, read);
  assert.equal(vc.name, 'ZZ Card Holder');
  const again = { last4: '5389', name: null };
  Object.defineProperty(again, 'pm', { value: 'pm_zz_name_1', enumerable: false });
  await fillVisitCardName(again, read);
  assert.equal(again.name, 'ZZ Card Holder');
  assert.equal(asked, 1, 'kept, not asked twice');

  // No name typed on Stripe's page: none shown.
  const blank = { name: null };
  Object.defineProperty(blank, 'pm', { value: 'pm_zz_name_2', enumerable: false });
  await fillVisitCardName(blank, async () => ({ billing_details: { name: null } }));
  assert.equal(blank.name, null);

  // Stripe failing leaves the card shown without a name.
  const down = { name: null };
  Object.defineProperty(down, 'pm', { value: 'pm_zz_name_3', enumerable: false });
  await fillVisitCardName(down, async () => { throw new Error('Stripe is down'); });
  assert.equal(down.name, null);

  // Nothing to read: nothing asked.
  await fillVisitCardName(null, () => { throw new Error('not asked'); });
});
