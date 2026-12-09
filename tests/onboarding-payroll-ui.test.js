/**
 * Onboarding's "How you get paid" step (asked for 2026-12-09): optional,
 * after the calendar, only while payouts are switched on for the salon. It
 * connects the person's own Stripe for Payroll through the same POST
 * {action: 'connect'} as Payroll's own button, and Skip for now goes on
 * without it. The server side is onboarding-payroll.integration.test.js.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const html = readFileSync(new URL('../staff/index.html', import.meta.url), 'utf8');
const body = (name) => {
  const at = html.search(new RegExp(`(?:async )?function ${name}\\(`));
  assert.ok(at >= 0, `${name} is in the page`);
  const rest = html.slice(at);
  return rest.slice(0, rest.search(/\r?\n\}\r?\n/) + 3);
};

test('the step comes after the calendar, for everyone setting up, only while payouts are on', () => {
  const obStepsFor = new Function(`${body('obStepsFor')}; return obStepsFor;`)();
  assert.deepEqual(obStepsFor(true, true), ['details', 'services', 'hours', 'calendar', 'payout', 'review']);
  assert.deepEqual(obStepsFor(true, false), ['details', 'services', 'hours', 'calendar', 'review']);
  assert.deepEqual(obStepsFor(false, true), ['details', 'calendar', 'payout', 'review']);
  assert.deepEqual(obStepsFor(false, false), ['details', 'calendar', 'review']);
  assert.match(body('showOnboarding'), /obStepsFor\(/);
  assert.match(body('showOnboarding'), /\/api\/staff\/payroll/, 'asks Payroll whether payouts are on and if they are connected');
});

test('it is named, optional, and Skip for now goes on without it', () => {
  assert.match(html, /payout: 'How you get paid'/);
  assert.match(html, /payout: 'Payroll \(optional\)'/);
  const paint = body('obPaint');
  assert.match(paint, /step === 'payout'/);
  assert.match(paint, /data-ob-stripe/);
  assert.match(paint, /step === 'payout' && !pay\.connected/, 'Skip for now while not connected');
  const guide = body('obGuide');
  assert.match(guide, /key: 'stripe'[^}]*opt: true/);
  assert.doesNotMatch(body('obMissing'), /payout|stripe/i, 'never required to finish');
});

test('Connect sends them to Stripe through Payroll\'s own connect, after saving the step', () => {
  const at = html.indexOf("closest('[data-ob-stripe]')");
  assert.ok(at > 0, 'the button has a handler');
  const handler = html.slice(at, at + 900);
  assert.match(handler, /obFlush\(\)/);
  assert.match(handler, /action: 'connect'/);
  assert.match(handler, /location\.assign/);
});

test('the review lists it, and says it can be done later', () => {
  const review = body('obReviewHtml');
  assert.match(review, /sec\('payout', 'How you get paid'/);
  assert.match(review, /Settings, Money/);
});
