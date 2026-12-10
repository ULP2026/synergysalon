/**
 * The "Starting at" price a client is shown (Luis, 2026-11-19 and 2026-12-01,
 * ClickUp 1k58pwrdan3): the lowest price among the stylists a client can be
 * booked with, worked out from what each typed, never stored or invented.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { priceUnit, startingPrices } from '../api/_lib/starting-price.js';

const cut = { slug: 'womens-cut', name: "Women's Cut", category: 'cuts', price_cents: null };
const corrective = { slug: 'corrective-color', name: 'Corrective Color', category: 'color', price_cents: null };
const row = (service, details, bookable = true) => ({ service, details, bookable });

test('the lowest of the stylists\' prices is the one shown', () => {
  const out = startingPrices([
    row(cut, { items: { 'womens-cut': { on: true, price: 65 } } }),
    row(cut, { items: { 'womens-cut': { on: true, price: 48.5 } } }),
  ]);
  assert.equal(out.get('womens-cut'), 48.5);
});

test('a stylist nobody can book online does not set the price', () => {
  const out = startingPrices([
    row(cut, { items: { 'womens-cut': { on: true, price: 20 } } }, false),
    row(cut, { items: { 'womens-cut': { on: true, price: 65 } } }),
  ]);
  assert.equal(out.get('womens-cut'), 65);
});

test('it is the price the booking itself would take: the service\'s, its kind\'s, then the menu\'s', () => {
  assert.equal(startingPrices([row(corrective, { color: { price: 90 } })]).get('corrective-color'), 90);
  assert.equal(startingPrices([row({ ...cut, price_cents: 4000 }, {})]).get('womens-cut'), 40);
  assert.equal(startingPrices([
    row(corrective, { color: { price: 90 }, items: { 'corrective-color': { price: 77 } } }),
  ]).get('corrective-color'), 77);
});

test('no price typed is no price shown, and neither is a zero', () => {
  assert.equal(startingPrices([row(cut, {})]).has('womens-cut'), false);
  assert.equal(startingPrices([row(cut, null)]).has('womens-cut'), false);
  assert.equal(startingPrices([row(cut, { items: { 'womens-cut': { price: 0 } } })]).has('womens-cut'), false);
  // One stylist with no price does not hide the other's.
  assert.equal(startingPrices([row(cut, {}), row(cut, { items: { 'womens-cut': { price: 65 } } })]).get('womens-cut'), 65);
});

test('a service is priced by the visit unless the salon marked it by the hour', () => {
  assert.equal(priceUnit('hour'), 'hour');
  for (const v of ['visit', '', null, undefined, 'day']) assert.equal(priceUnit(v), 'visit');
});

// The salon's own example (2026-12-10): Dina $65, Kim $45, the website says
// Women's Cut starting at $45, whichever order the two are read in.
test('Dina $65 and Kim $45 for a Women\'s Cut: starting at $45', () => {
  const dina = row(cut, { items: { 'womens-cut': { on: true, price: 65 } } });
  const kim = row(cut, { items: { 'womens-cut': { on: true, price: 45 } } });
  assert.equal(startingPrices([dina, kim]).get('womens-cut'), 45);
  assert.equal(startingPrices([kim, dina]).get('womens-cut'), 45);
});

// A service nobody offers has no row at all, so no price; and /pricing
// lists only services somebody bookable offers (2026-12-10).
test('a service nobody offers is not shown', async () => {
  assert.equal(startingPrices([]).has('womens-cut'), false);
  const page = (await import('node:fs')).readFileSync(new URL('../pricing.html', import.meta.url), 'utf8');
  assert.match(page, /filter\(function \(s\) \{ return s\.stylists && s\.stylists\.length; \}\)/);
});
