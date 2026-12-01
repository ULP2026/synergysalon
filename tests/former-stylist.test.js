/**
 * A stylist who left the salon is not named anywhere in this repository
 * (the salon's instruction, through Luis, 2026-12-01). The check holds her
 * first name only as its md5, so this file does not name her either; the
 * removal itself (former-stylists.js) matches her chair the same way.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const FIRST_NAME_MD5 = '4dafc7f58618344255bf5846892932df';
const md5 = (s) => createHash('md5').update(s).digest('hex');

test('no tracked file names the stylist who left', () => {
  const root = new URL('../', import.meta.url);
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean)
    .filter((f) => !/\.(png|jpe?g|webp|gif|ico|mp4|woff2?|ttf|pdf)$/i.test(f));
  // A file renamed or added but not yet committed is checked too.
  const extra = execFileSync('git', ['ls-files', '-z', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8' })
    .split('\0').filter((f) => f && !/\.(png|jpe?g|webp|gif|ico|mp4|woff2?|ttf|pdf)$/i.test(f));
  const naming = [];
  for (const f of [...new Set([...files, ...extra])]) {
    let text;
    try { text = readFileSync(new URL(f, root), 'utf8'); } catch { continue; }
    if (f.split(/[\\/._-]/).some((part) => md5(part.toLowerCase()) === FIRST_NAME_MD5)) naming.push(f);
    else if ((text.toLowerCase().match(/[a-z]+/g) || []).some((w) => w.length === 5 && md5(w) === FIRST_NAME_MD5)) naming.push(f);
  }
  assert.deepEqual(naming, []);
});
