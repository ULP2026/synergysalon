/**
 * The Owner view / Stylist view switch on screen (2026-12-08, Luis: one
 * login for Dina with a switch between the two; Chief: kept per login,
 * starts on Owner view, the chip always shows in Stylist view). The server
 * side is in owner-view.integration.test.js.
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

test('My Settings opens with the View card, both views, and the chip in the top bar', () => {
  const card = html.indexOf('id="viewCard"');
  const profile = html.indexOf('My Profile</h2>');
  assert.ok(card > 0 && card < profile, 'the switch is first in My Settings');
  assert.match(html, /id="viewCard" hidden/, 'hidden until /me says this login can switch');
  assert.match(html, /data-view="owner"[^>]*>Owner view</);
  assert.match(html, /data-view="stylist"[^>]*>Stylist view</);
  assert.match(html, /<header class="grn">[\s\S]*id="viewChip" hidden[^>]*>Stylist view<\/button>[\s\S]*<\/header>/);
});

test('it is drawn from /me, and only for a login that can switch', () => {
  const paint = body('paintView');
  assert.match(paint, /\$\('viewCard'\)\.hidden = !v\.canSwitch/);
  assert.match(paint, /\$\('viewChip'\)\.hidden = !\(v\.canSwitch && v\.mode === 'stylist'\)/);
  assert.match(body('paintMe'), /paintView\(\)/, 'painted with the rest of My Settings');
});

test('switching saves on the login and starts the app again; the chip goes back to Owner view', () => {
  const set = body('setView');
  assert.match(set, /api\('\/api\/staff\/profile', \{ method: 'PATCH', body: JSON\.stringify\(\{ view: mode \}\) \}\)/);
  assert.match(set, /location\.href = HOME_PATH/);
  assert.match(html, /\$\('viewChip'\)\.onclick = \(\) => setView\('owner'\)/);
});

test('the new words are in Spanish too', () => {
  const at = html.indexOf('const I18N_ES = {');
  const dict = html.slice(at, html.indexOf('\n};', at));
  for (const k of ['Owner view', 'Stylist view', 'View',
    'Owner view shows the whole salon. Stylist view shows only your own appointments and clients, as a stylist sees them.',
    'You are in Stylist view. Tap to go back to Owner view.']) {
    assert.ok(dict.includes(`'${k}':`), `I18N_ES has "${k}"`);
  }
});
