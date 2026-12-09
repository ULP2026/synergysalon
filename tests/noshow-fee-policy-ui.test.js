// The No-show policy card shows each stylist's own no-show fee beside their
// name, for the owner to set (RJ, 2026-12-09: "move that under No show
// policy"; kept in the stylist's own settings too). Saved with Save policy
// through PATCH /api/staff/money {noShowFee: {stylist, fee}}.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../staff/index.html', import.meta.url), 'utf8');
const between = (a, b) => {
  const i = html.indexOf(a);
  assert.ok(i >= 0, `missing ${a}`);
  return html.slice(i, html.indexOf(b, i));
};
const card = between('function paintPolicyCard()', "$('nsCard').addEventListener('input'");
const save = between("$('nsCard').addEventListener('click'", '// ── stylist pay ──');

test('each stylist has a fee box beside their name on the policy card', () => {
  assert.match(card, /data-ns-fee="\$\{esc\(s\.slug\)\}"/);
  assert.match(card, /no-show fee, in dollars/);
  // A chair without a login cannot have a fee: its box is shut and says why.
  assert.match(card, /login !== true/);
  assert.match(card, /Needs a login first/);
});

test('the fee boxes are read into the form and saved one stylist at a time', () => {
  assert.match(between('function policyForm()', 'function paintPolicyCard()'), /fees:/);
  assert.match(between("$('nsCard').addEventListener('input'", "$('nsCard').addEventListener('change'"), /dataset\.nsFee/);
  assert.match(save, /noShowFee: \{ stylist: slug, fee/);
  assert.match(save, /fee: r\.feeCents/);
});

test('the policy list no longer borrows the pink no-show warning style', () => {
  assert.doesNotMatch(card, /class="ns-list/);
  assert.match(card, /class="ns-pick/);
  assert.match(html, /\.ns-pick \{/);
});

test('the policy card no longer says the fee is set only in the stylist settings', () => {
  assert.doesNotMatch(card, /Each stylist sets their own in their settings/);
  assert.match(card, /also set it in their own settings/);
});
