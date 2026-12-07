/**
 * The client profile's Activity, as Luis asked (via RJ, 2026-12-07):
 *
 *   - oldest at the top and the newest at the bottom, like a conversation,
 *     just above the message box, and the panel opens scrolled to it;
 *   - a no-show reads "No Show", the ticket button's own words, where it
 *     read "Didn't show up";
 *   - something that has just happened never reads "upcoming": the browser's
 *     clock can run a little behind the server's, and the no-show marked
 *     during the $1 test (2026-12-06) showed "upcoming" for that reason.
 *
 * Read from staff/index.html and contacts.js, as staff-profile-ui.test.js
 * does: the page's own functions are run where they stand alone.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const html = readFileSync(new URL('../staff/index.html', import.meta.url), 'utf8');
const contacts = readFileSync(new URL('../api/staff/_routes/contacts.js', import.meta.url), 'utf8');
const body = (name) => {
  const at = html.search(new RegExp(`(?:async )?function ${name}\\(`));
  assert.ok(at >= 0, `${name} is in the page`);
  const rest = html.slice(at);
  return rest.slice(0, rest.search(/\r?\n\}\r?\n/) + 3);
};
const fn = (name) => new Function(`${body(name)}; return ${name};`)();

test('Activity lists the oldest first and the newest last', () => {
  const tlOrder = fn('tlOrder');
  const fromServer = [
    { title: 'No Show', at: '2026-12-06T22:52:00Z' },
    { title: 'Appointment Booked', at: '2026-12-05T15:00:00Z' },
    { title: 'Client Created', at: '2026-12-05T14:00:00Z' },
  ];
  assert.deepEqual(tlOrder(fromServer).map((e) => e.title), ['Client Created', 'Appointment Booked', 'No Show']);
  assert.equal(fromServer[0].title, 'No Show', 'the list it was given is left as it was');
  assert.match(body('renderTimeline'), /tlOrder\(/, 'the timeline is drawn in that order');
});

test('Activity opens scrolled to the newest, above the message box', () => {
  assert.match(body('renderTimeline'), /pxRight'\)\.scrollTop = /);
});

test('on a phone it opens at the newest too, where the whole profile scrolls', () => {
  // Under 861px the panel is overflow: visible and .px-body is the scroller
  // (Boss's note on 3df1fac, 2026-12-07).
  assert.match(html, /@media \(max-width: 860px\)[\s\S]*?\.px-body \{[^}]*overflow-y: auto/);
  assert.match(body('renderTimeline'), /closest\('\.px-body'\)/);
  assert.match(body('renderTimeline'), /pxBody\.scrollTop = pxBody\.scrollHeight/);
});

test('a short Activity sits on the message box, not under the filters', () => {
  // RJ, 2026-12-07: with a few events the list sat at the top and left a gap
  // above the message box. Like a conversation, it is pushed down onto the
  // box; the header and filters stay at the top, and a long list still
  // scrolls (an auto margin is zero once there is no space to give).
  assert.match(html, /\.px-right > \.tl \{[^}]*margin-top: auto/);
  assert.match(html, /\.px-right > \.tl \+ \.px-compose \{[^}]*margin-top: 16px/,
    'the box does not take the free space too, or the list would float in the middle');
  assert.match(body('renderTimeline'), /\$\{body\}\$\{composeHtml\(\)\}/, 'the list is directly before the message box');
});

test('a no-show reads No Show everywhere', () => {
  assert.ok(!html.includes('Didn’t show up') && !html.includes("Didn't show up"), 'not in the console');
  assert.ok(!contacts.includes('Didn’t show up'), 'not in the Activity the server builds');
  assert.match(contacts, /'No Show': 'noshow'/, 'still coloured as a no-show');
  assert.match(contacts, /status === 'no_show'\) add\('appointment', a\.updated_at, 'No Show'/);
  assert.match(body('cardMarks'), /'No Show'/);
});

test('what has just happened reads "just now", even with the clock a little behind', () => {
  const ago = fn('ago');
  assert.equal(ago(new Date(Date.now() + 45e3).toISOString()), 'just now');
  assert.equal(ago(new Date(Date.now() - 10e3).toISOString()), 'just now');
  assert.equal(ago(new Date(Date.now() + 3 * 3600e3).toISOString()), 'upcoming');
});
