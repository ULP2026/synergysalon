/**
 * How long a service takes with the stylist doing it, and which parts of it
 * they are working (api/_lib/timing.js). No database needed.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { combineServices } from '../api/_lib/availability.js';
import { cleanBreaks, cleanDown, ownPrice, timedService, timingKey, withoutOwnPrices, workSpans } from '../api/_lib/timing.js';

const svc = (slug, name, category, duration, buffer = 15) => ({
  slug, name, category, duration_min: duration, buffer_min: buffer, price_cents: null,
});
const balayage = svc('balayage', 'Balayage', 'color', 180);
const single = svc('single-process-color', 'Single Process Color', 'color', 90);
const colorCut = svc('color-and-cut', 'Color & Cut', 'color', 180);
const haircut = svc('haircuts', 'Haircut', 'cuts', 60, 10);

const mine = {
  color: { on: true, start: 40, break: 35, finish: 30, highlights: { start: 60, break: 45, finish: 50 } },
  cuts: { on: true, duration: 45 },
};

test('highlights, balayage and foils are timed by the Highlights figures; other color by Color', () => {
  assert.equal(timingKey(balayage), 'highlights');
  assert.equal(timingKey(svc('highlights-and-foils', 'Highlights & Foils', 'color', 150)), 'highlights');
  assert.equal(timingKey(single), 'color');
  assert.equal(timingKey(haircut), 'cuts');
});

test("a stylist's Start, Break and Finish are the service's length, with the Break inside it", () => {
  assert.deepEqual(
    [timedService(balayage, mine).duration_min, timedService(balayage, mine).breaks],
    [155, [[60, 45]]],
  );
  // Single Process Color: their parts, the Break never under the salon's 45.
  assert.deepEqual(
    [timedService(single, mine).duration_min, timedService(single, mine).breaks],
    [40 + 45 + 30, [[40, 45]]],
  );
  // Color & Cut: their cut, then the color's parts; the Break is never
  // shorter than the salon's 45.
  assert.deepEqual(
    [timedService(colorCut, mine).duration_min, timedService(colorCut, mine).breaks],
    [45 + 40 + 45 + 30, [[85, 45]]],
  );
  // Any other kind: their own single figure.
  assert.equal(timedService(haircut, mine).duration_min, 45);
  assert.deepEqual(timedService(haircut, mine).breaks, []);
});

test('Color & Cut with nothing typed is the salon\'s 45/45/45/45, the stylist free while it processes', () => {
  const visit = timedService(colorCut, {});
  assert.equal(visit.duration_min, 180);
  assert.deepEqual(visit.breaks, [[90, 45]]);
  // Cut 0-45, apply 45-90, processing 90-135 (free), finish 135-180.
  assert.deepEqual(workSpans({ durationMin: 180, bufferMin: 0, breaks: visit.breaks }), [[0, 90], [135, 180]]);
  // A longer processing time is kept; only the cut typed, the color is the salon's.
  assert.deepEqual(timedService(colorCut, { color: { start: 45, break: 60, finish: 45 } }).breaks, [[90, 60]]);
  assert.deepEqual(timedService(colorCut, { cuts: { duration: 30 } }).breaks, [[75, 45]]);
});

test('Single Process Color with nothing typed is 45/45/45, the stylist free while it processes', () => {
  for (const details of [{}, { color: { duration: 75 } }, { color: { start: 30, break: 20 } }]) {
    const visit = timedService(single, details);
    assert.equal(visit.duration_min, 135);
    assert.deepEqual(visit.breaks, [[45, 45]]);
  }
  assert.deepEqual(workSpans({ durationMin: 135, bufferMin: 0, breaks: [[45, 45]] }), [[0, 45], [90, 135]]);
});

test('nothing typed, or half a timing, falls back to the services table', () => {
  assert.equal(timedService(balayage, {}).duration_min, 180);
  assert.equal(timedService(haircut, { cuts: { on: true, duration: null } }).duration_min, 60);
  const gloss = svc('gloss-or-toner', 'Gloss or Toner', 'color', 45);
  // A Break with no Finish is not a timing: guessing its end would sell time.
  assert.equal(timedService(gloss, { color: { start: 30, break: 20 } }).duration_min, 45);
  // A color length saved before the parts existed is still used.
  assert.equal(timedService(gloss, { color: { duration: 75 } }).duration_min, 75);
  assert.deepEqual(timedService(gloss, { color: { duration: 75 } }).breaks, []);
});

test('several services: lengths, breaks and clean-downs add up end to end', () => {
  // A 45-minute cut, its 10-minute clean-down, then a balayage whose Break
  // starts 60 minutes into it: 45 + 10 + 60 = 115 minutes from the start.
  const visit = combineServices(timedService(haircut, mine), [timedService(balayage, mine)]);
  assert.equal(visit.durationMin, 45 + 10 + 155);
  assert.equal(visit.bufferMin, 15);
  assert.deepEqual(visit.breaks, [[115, 45]]);
  // Picked the other way round, the cut still goes first.
  const back = combineServices(timedService(balayage, mine), [timedService(haircut, mine)]);
  assert.deepEqual(back.names, ['Haircut', 'Balayage']);
  assert.equal(back.durationMin, 45 + 10 + 155);
  assert.deepEqual(back.breaks, [[115, 45]]);
});

test('a stylist works the guest time with its breaks cut out, turnaround apart', () => {
  const visit = { durationMin: 155, bufferMin: 15, breaks: [[60, 45]] };
  assert.deepEqual(workSpans(visit), [[0, 60], [105, 155]]);
  assert.deepEqual(cleanDown(visit), [[155, 170]]);
  // The two are asked for separately because availability.js counts the
  // second one against some things and not others.
  assert.deepEqual(workSpans({ durationMin: 60, bufferMin: 10, breaks: [] }), [[0, 60]]);
  assert.deepEqual(cleanDown({ durationMin: 60, bufferMin: 0 }), [], 'no turnaround, no span');
});

test('a service exactly as long as a processing break fits inside it', () => {
  // The 21 October gap: a colour Break running from 90 to 135 minutes in,
  // and a 45-minute service offered at 90. Its own time has to fit the hole
  // exactly, or the salon is looking at 45 free minutes it cannot sell.
  const colour = workSpans({ durationMin: 225, bufferMin: 15, breaks: [[90, 45]] });
  assert.deepEqual(colour, [[0, 90], [135, 225]]);
  const blowout = workSpans({ durationMin: 45, bufferMin: 10, breaks: [] });
  assert.deepEqual(blowout, [[0, 45]]);
  // Shifted to 90 minutes in: 90 to 135, ending where the Finish begins.
  // Touching is not overlapping.
  const [from, to] = [90 + blowout[0][0], 90 + blowout[0][1]];
  assert.deepEqual([from, to], [90, 135]);
  assert.ok(!colour.some(([a, b]) => from < b && to > a), 'it sits in the Break');
  // Its turnaround does run into the Finish, which is why the rule that
  // ignores it is the narrow one in availability.js and not this file.
  const [tail] = cleanDown({ durationMin: 45, bufferMin: 10 });
  assert.deepEqual([90 + tail[0], 90 + tail[1]], [135, 145]);
});

test('breaks the database is given are whole minutes inside the visit', () => {
  assert.deepEqual(cleanBreaks([[60, 45], [0, 10], [150, 30], ['x', 5]], 160), [[60, 45]]);
  assert.deepEqual(cleanBreaks(null, 60), []);
});

test('a booking takes the price the stylist typed, never an invented one', () => {
  const priced = {
    cuts: { on: true, price: 45.5 },
    color: { on: true, price: '120', highlights: { price: 180 } },
    treatments: { on: true, price: '' },
  };
  // Each service by its kind, from dollars to cents.
  assert.equal(ownPrice(priced, haircut), 4550);
  assert.equal(ownPrice(priced, single), 12000);
  assert.equal(ownPrice(priced, balayage), 18000);
  // Color & Cut is both added, only when both are typed.
  assert.equal(ownPrice(priced, colorCut), 16550);
  assert.equal(ownPrice({ color: { price: 120 } }, colorCut), null);
  // Nothing typed, or nonsense: no price, so the table's (empty) stands.
  assert.equal(ownPrice(priced, svc('deep', 'Deep Conditioning', 'treatments', 30)), null);
  assert.equal(ownPrice({ cuts: { price: 'abc' } }, haircut), null);
  assert.equal(ownPrice(null, haircut), null);
  // And it reaches the visit, priced only when every part is.
  assert.equal(timedService(haircut, priced).price_cents, 4550);
  assert.equal(timedService(haircut, {}).price_cents, null);
  assert.equal(combineServices(timedService(haircut, priced), [timedService(single, priced)]).priceCents, 16550);
  assert.equal(combineServices(timedService(haircut, priced), [timedService(single, {})]).priceCents, null);
});

// The menu of 2026-11-05: Color's fields are Color, Partial Highlights and
// Full Highlights. Full is the set that was "Highlights" (still stored as
// `highlights`), so balayage and Biolage keep their timing.
test('Partial Highlights has its own figures; Full Highlights times every other highlight', () => {
  const partial = svc('partial-highlights', 'Partial Highlights', 'color', 120);
  const full = svc('full-highlights', 'Full Highlights', 'color', 150);
  assert.equal(timingKey(partial), 'partial');
  assert.equal(timingKey(full), 'highlights');
  assert.equal(timingKey(svc('biolage-highlights', 'Biolage Highlights', 'color', 150)), 'highlights');
  const withPartial = { ...mine, color: { ...mine.color, partial: { start: 30, break: 30, finish: 20, price: 95 } } };
  assert.deepEqual([timedService(partial, withPartial).duration_min, timedService(partial, withPartial).breaks], [80, [[30, 30]]]);
  assert.deepEqual([timedService(full, withPartial).duration_min, timedService(full, withPartial).breaks], [155, [[60, 45]]]);
  // No Partial figures typed: booked by the Full ones (never too short), else the menu's.
  assert.equal(timedService(partial, mine).duration_min, 155);
  assert.equal(timedService(partial, {}).duration_min, 120);
  // Its price is its own row's, or the one typed beside it as a service.
  assert.equal(ownPrice(withPartial, partial), 9500);
  assert.equal(ownPrice({ ...withPartial, items: { 'partial-highlights': { price: 110 } } }, partial), 11000);
});

test('the Color price is the price of any color service with none of its own', () => {
  const details = { color: { on: true, price: 80, highlights: {} }, items: { balayage: { price: 150 } } };
  assert.equal(ownPrice(details, single), 8000);
  assert.equal(ownPrice(details, svc('full-highlights', 'Full Highlights', 'color', 150)), 8000);
  assert.equal(ownPrice(details, svc('partial-highlights', 'Partial Highlights', 'color', 120)), 8000);
  assert.equal(ownPrice(details, balayage), 15000, 'its own price wins');
  assert.equal(ownPrice({ color: { on: true } }, single), null, 'never invented');
});

// Luis via Chief, 2026-12-02: nothing is set up for a stylist, service prices
// included, until they have a login. Their minutes still time the visit.
test('withoutOwnPrices drops every price a stylist typed and keeps their minutes', () => {
  const typed = {
    cuts: { on: true, price: 50, duration: 45 },
    color: { on: true, price: 90, start: 40, break: 35, finish: 30, highlights: { price: 150, start: 60 }, partial: { price: 120 } },
    items: { haircuts: { on: true, price: 55, duration: 40 }, balayage: { on: false } },
    noShowFee: 25, notes: 'x', lunch: false,
  };
  const bare = withoutOwnPrices(typed);
  assert.deepEqual(bare, {
    cuts: { on: true, duration: 45 },
    color: { on: true, start: 40, break: 35, finish: 30, highlights: { start: 60 }, partial: {} },
    items: { haircuts: { on: true, duration: 40 }, balayage: { on: false } },
    notes: 'x', lunch: false,
  });
  assert.equal(typed.cuts.price, 50, 'the original is left alone');
  assert.equal(ownPrice(bare, haircut), null);
  assert.equal(timedService({ ...haircut, price_cents: 3000 }, bare).price_cents, 3000, "the menu's own price still applies");
  assert.equal(timedService(haircut, bare).duration_min, 40);
  assert.deepEqual(withoutOwnPrices(null), {});
});
