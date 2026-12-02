/**
 * The SynergyApp documentation is not the salon's to host (Luis, 2026-12-01):
 * it lives on thesynergyapp.com/documentation. This site keeps no copy, its
 * old address sends visitors and search engines there for good, and the
 * sitemap no longer lists it.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';

const root = new URL('../', import.meta.url);
const read = (p) => readFileSync(new URL(p, root), 'utf8');

test('/documentation is gone from this site and redirects to thesynergyapp.com for good', () => {
  assert.equal(existsSync(new URL('documentation.html', root)), false, 'no copy of the page here');
  const { redirects } = JSON.parse(read('vercel.json'));
  const moved = redirects.filter((r) => r.source === '/documentation');
  assert.equal(moved.length, 1);
  assert.equal(moved[0].destination, 'https://thesynergyapp.com/documentation');
  assert.equal(moved[0].permanent, true);
  assert.equal(moved[0].has, undefined, 'every host of this project, not one');
  assert.doesNotMatch(read('sitemap.xml'), /\/documentation</);
});
