/**
 * Safari and the pages' structured data (2026-12-09, seen live on a call:
 * a red "[bundle] TypeError: undefined is not an object (evaluating
 * 'r["@context"].toLowerCase')" bar along the foot of synergysalon.com in
 * Safari, extensions off).
 *
 * Safari reads each <script type="application/ld+json"> itself and expects
 * one object with its own @context; a block holding an array of them is
 * valid JSON-LD, but Safari's reader fails on it (WebKit bug 255764), and
 * the bundle's error sink printed that failure on the page for every
 * visitor. Each page now has one object per block, in its static head and
 * in its template, and the sink prints only on a local or *.vercel.app
 * address: a visitor never sees it, whatever fails.
 *
 * A new design export brings the arrays and the sink back: re-apply.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const PAGES = [
  'index.html', 'hair-color-valrico.html', 'hair-treatments-valrico.html', 'haircuts-valrico.html',
  'hair-styling-valrico.html', 'hair-salon-riverview.html', 'hair-salon-brandon.html',
  'hair-salon-fishhawk.html', 'scalp-analysis-valrico.html',
];
const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');

/** Every ld+json block's text, from the static head and from the template (unescaped). */
function blocks(html) {
  const out = [];
  for (const m of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) out.push(['head', m[1]]);
  const tm = html.match(/<script type="__bundler\/template"[^>]*>([\s\S]*?)<\/script>/);
  if (tm) {
    const tpl = JSON.parse(tm[1]);
    for (const m of tpl.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) out.push(['template', m[1]]);
  }
  return out;
}

for (const page of PAGES) {
  test(`${page}: one structured-data object per block, each with its @context`, () => {
    const list = blocks(read(page));
    assert.ok(list.filter(([w]) => w === 'head').length >= 1, 'the static head has its structured data');
    assert.ok(list.filter(([w]) => w === 'template').length >= 2, 'and so does the template');
    for (const [where, text] of list) {
      const d = JSON.parse(text);
      assert.ok(!Array.isArray(d), `${where}: not an array`);
      assert.equal(typeof d['@context'], 'string', `${where}: its own @context`);
    }
  });

  test(`${page}: the bundle's error bar shows only on a test address`, () => {
    const html = read(page);
    const at = html.indexOf("window.addEventListener('error'");
    assert.ok(at > 0);
    const sink = html.slice(at, html.indexOf("'[bundle] ' +", at));
    assert.match(sink, /vercel\\.app/);
    assert.match(sink, /localhost/);
  });
}
