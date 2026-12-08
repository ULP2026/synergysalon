/**
 * The team member window's buttons (RJ, 2026-12-07, during the live payments
 * test): for somebody invited but not set up, the foot holds Remove from
 * team, Resend Invitation, Cancel and Save. At 560px the four need about
 * 566px, and the dialog's overflow: hidden cut Save off at the right edge.
 * The phone rule (max-width 440px) already wrapped; a computer did not.
 *
 * When Resend Invitation is showing, Cancel and Save take the first row on
 * the right and the other two go under them, so Save is always whole.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const html = readFileSync(new URL('../staff/index.html', import.meta.url), 'utf8');
const rule = (sel) => {
  const at = html.indexOf(`${sel} {`);
  assert.ok(at >= 0, `${sel} has a rule`);
  return html.slice(at, html.indexOf('}', at));
};

test('the foot wraps when Resend Invitation is showing', () => {
  assert.match(rule('.md-foot:has(> #memberResend:not(.hidden))'), /flex-wrap: wrap/);
});

test('Cancel and Save stay together on the first row, the others under them', () => {
  const lower = rule('.md-foot:has(> #memberResend:not(.hidden)) > :is(#memberDanger, #memberResend)');
  assert.match(lower, /order: 2/);
  // The spacer and Cancel/Save keep order 0, so they fill the first row and
  // the spacer pushes Save to the right edge.
  assert.doesNotMatch(html, /#memberSave[^{]*\{[^}]*order:/);
});

test('a full-width break sits between the two rows', () => {
  // The spacer has no width of its own, so without a forced break Remove
  // would still fit on the first row, after Save.
  const brk = rule('.md-foot:has(> #memberResend:not(.hidden))::after');
  assert.match(brk, /order: 1/);
  assert.match(brk, /flex-basis: 100%/);
});

test('the body gives the second row its height, so it is not cut off at the bottom', () => {
  const body = rule('dialog.member:has(.md-foot > #memberResend:not(.hidden)) .md-body');
  assert.match(body, /max-height: calc\(100dvh - 316px\)/);
  assert.match(rule('.md-body'), /max-height: calc\(100dvh - 260px\)/, 'one row: as it was');
  // A phone puts Remove on a row of its own, so Resend is a third row.
  assert.match(html, /@media \(max-width: 440px\) \{\s*dialog\.member:has\(\.md-foot > #memberResend:not\(\.hidden\)\) \.md-body \{[^}]*max-height: calc\(100dvh - 372px\)/);
});

test('the buttons are still in the foot, in the same order in the markup', () => {
  const foot = html.slice(html.indexOf('<footer class="md-foot">'), html.indexOf('</footer>', html.indexOf('<footer class="md-foot">')));
  const ids = [...foot.matchAll(/id="(member\w+)"/g)].map((m) => m[1]);
  assert.deepEqual(ids, ['memberDanger', 'memberResend', 'memberSave']);
});
