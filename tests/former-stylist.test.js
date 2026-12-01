/**
 * A stylist who left the salon is not named anywhere in this repository
 * (the salon's instruction, through Luis, 2026-12-01).
 *
 * The word to look for is never in the repository either: not even as a
 * hash, since the hash of a short first name is reversed in a moment
 * (review, 2026-12-02). It is read from FORMER_STYLIST_WORD or from
 * `.superpowers/sdd/former-stylist-word`, which git ignores; without either the
 * name check is skipped and says so.
 *
 * Nothing in the app looks for her any more: her removal ran on every
 * database she was in (the live one, which previews share; the seed never
 * creates her chair), so the block that did it is gone and its migration is
 * a no-op. Keeping it would have had this branch and the code already
 * deployed rewrite each other's marker on the shared database forever.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';

const root = new URL('../', import.meta.url);
const WORD_FILE = '.superpowers/sdd/former-stylist-word';
const word = (process.env.FORMER_STYLIST_WORD
  || (existsSync(new URL(WORD_FILE, root)) ? readFileSync(new URL(WORD_FILE, root), 'utf8') : '')).trim().toLowerCase();
const BINARY = /\.(png|jpe?g|webp|gif|ico|mp4|woff2?|ttf|pdf)$/i;

test('no tracked file names the stylist who left', { skip: word ? false : `set FORMER_STYLIST_WORD or ${WORD_FILE}` }, () => {
  // The word's own file must stay out of git.
  assert.doesNotThrow(() => execFileSync('git', ['check-ignore', '-q', WORD_FILE], { cwd: root }), `${WORD_FILE} is ignored`);
  const list = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).split('\0').filter((f) => f && !BINARY.test(f));
  // A file renamed or added but not yet committed is checked too.
  const files = new Set([...list(['ls-files', '-z']), ...list(['ls-files', '-z', '--others', '--exclude-standard'])]);
  const naming = [];
  for (const f of files) {
    let text;
    try { text = readFileSync(new URL(f, root), 'utf8'); } catch { continue; }
    if (f.toLowerCase().includes(word) || text.toLowerCase().includes(word)) naming.push(f);
  }
  assert.deepEqual(naming, []);
});

test('nothing in the app looks for her any more: no removal block, and its migration does nothing', () => {
  assert.equal(existsSync(new URL('api/_lib/former-stylists.js', root)), false);
  assert.doesNotMatch(readFileSync(new URL('api/_lib/ensure-schema.js', root), 'utf8'), /former-stylists|REMOVE_FORMER_STYLIST/);
  const sql = readFileSync(new URL('db/migrations/065-former-stylist-removed.sql', root), 'utf8')
    .split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
  assert.doesNotMatch(sql, /\b(UPDATE|DELETE|INSERT|COMMENT|ALTER|DO)\b/i, 'a no-op');
  assert.doesNotMatch(sql, /[0-9a-f]{32}/i, 'and no fingerprint of her');
});
