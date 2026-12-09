/**
 * RJ, 2026-12-09: setup (onboarding) shows a simple human avatar, not a 3D
 * emoji face, for anyone who has not uploaded a photo, and saves that one.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { avatarFrom } from '../api/staff/_routes/profile.js';

const html = readFileSync(new URL('../staff/index.html', import.meta.url), 'utf8');
const body = (name) => {
  const at = html.search(new RegExp(`(?:async )?function ${name}\\(`));
  assert.ok(at >= 0, `${name} is in the page`);
  const rest = html.slice(at);
  return rest.slice(0, rest.search(/\r?\n\}\r?\n/) + 3);
};

test('setup: a simple human avatar, saved by the server, used wherever setup shows or saves a default', () => {
  assert.ok(existsSync(new URL('../assets/avatars/person.png', import.meta.url)), 'the picture exists');
  assert.equal(avatarFrom('/assets/avatars/person.png'), '/assets/avatars/person.png');
  assert.match(html, /const OB_AVATAR = '\/assets\/avatars\/person\.png';/);
  const ob = html.slice(html.indexOf('const obHasPhoto'), html.indexOf('function karenFlyHome('));
  assert.ok(ob.length > 1000, 'the setup code was found');
  assert.doesNotMatch(ob, /charAvatar\(/, 'setup never draws a 3D emoji default');
  assert.match(ob, /obPic\(\)/);
  assert.match(body('obPic'), /obHasPhoto\(\) \? ob\.avatar : OB_AVATAR/);
});
