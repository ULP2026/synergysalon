// Each stylist's own no-show policy (Luis via Chief, 2026-12-11): on/off,
// cancel window and grace period sit in the person's window, in Other under
// their No-show & late-cancel fee, and Money no longer has a salon-wide
// No-show policy card. The owner and admins change it; a stylist reads their
// own until self-edit is switched on (`noShowSelfEdit`). Beside it, an owner
// or admin has "Also works as a stylist", off by default.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../staff/index.html', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const between = (a, b) => {
  const i = html.indexOf(a);
  assert.ok(i >= 0, `missing ${a}`);
  const j = html.indexOf(b, i);
  assert.ok(j > i, `missing ${b} after ${a}`);
  return html.slice(i, j);
};
const paint = between('function paintMemberNs()', "document.addEventListener('click', async (e) => {\n  if (e.target.closest('#mnsOn'))");
const save = between("if (e.target.closest('#mnsOn'))", "document.addEventListener('input', (e) => {\n  if (e.target.id === 'mnsWindow'");
const also = between('function paintAlsoStylist(m, self)', 'function paintOwn()');

test('Money has no salon-wide No-show policy card any more', () => {
  assert.doesNotMatch(html, /id="nsCard"/);
  assert.doesNotMatch(html, /function paintPolicyCard\(/);
  assert.doesNotMatch(html, /function policyChanges\(/);
});

test('the policy sits in Other, under the fee box', () => {
  const other = between('function otherGroup()', 'function setOtherOpen(open)');
  assert.match(other, /fee\.insertAdjacentHTML\('afterend', '<div class="mns" id="memberNs" hidden><\/div>'\)/);
  assert.match(between('function paintOtherVisibility()', 'let nsFor = null;'), /\$\('memberNs'\)\.hidden/);
});

test('its own figures first, the salon policy only for a chair with none', () => {
  assert.match(paint, /const own = chair\.own && typeof chair\.own === 'object'/);
  assert.match(paint, /on: own \? own\.on === true :/);
  assert.match(paint, /windowHours: own\?\.windowHours \?\? base\.windowHours \?\? 24/);
  assert.match(paint, /graceMin: own\?\.graceMin \?\? base\.graceMin \?\? 20/);
});

test('only the owner and admins change it, unless self-edit is switched on', () => {
  assert.match(paint, /const edit = moneyCfg\.canEdit === true \|\| \(moneyCfg\.noShowSelfEdit === true && nsFor\.self\)/);
  assert.match(paint, /Only the salon owner or an admin can change this\./);
  // Switching on is shut without a login or card charges, and says why.
  assert.match(paint, /const shut = !v\.on && \(noLogin \|\| moneyCfg\.chargesReady === false\)/);
  assert.match(paint, /Needs a login before the policy can be on\./);
});

test('Save sends that one stylist policy to the money route', () => {
  assert.match(save, /noShow: \{ stylist: slug, on: \$\('mnsOn'\)\.getAttribute\('aria-checked'\) === 'true', windowHours, graceMin \}/);
  assert.match(save, /\/\^\\d\{1,4\}\$\//);
  assert.match(save, /own: r\.noShow/);
});

test('Also works as a stylist: owner and admins only, off hides their work, saved at once', () => {
  assert.match(html, /id="memberAlsoWrap" hidden/);
  assert.match(also, /\['owner', 'admin'\]\.includes\(m\.role\)/);
  assert.match(also, /!\(self && me\?\.user\?\.agency\)/);
  assert.match(also, /classList\.toggle\('not-sty', !on\)/);
  assert.match(also, /\/api\/staff\/profile', \{ method: 'PATCH', body: JSON\.stringify\(\{ alsoStylist: want \}\)/);
  assert.match(also, /action: 'update', alsoStylist: want/);
  assert.match(html, /#memberWork\.not-sty \.mw-svc/);
});
