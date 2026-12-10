/**
 * The home page's opening photos (2026-12-10, Sydaria's Mac: synergysalon.com
 * stuck on a photo of foils in Safari and Chrome, every time).
 *
 * The loader's three photos (`.hero-flash`) sit over the whole hero, and the
 * only thing that ever hid them was the end of the opening animation. When
 * the animation does not run, the photo stays for good: with Reduce motion
 * on (the page skips the animation), or when the animation library is not
 * ready within 1.8 seconds (the arming script then drops `js-anim`). Now
 * they are shown only while `js-anim` is on, which is exactly when the
 * animation runs and hides them itself.
 *
 * A new design export brings the old rule back: re-apply.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const tpl = JSON.parse(html.match(/<script type="__bundler\/template"[^>]*>([\s\S]*?)<\/script>/)[1]);

/** Every declaration block for exactly this selector, in order. */
const rules = (sel) => {
  const out = [];
  let i = -1;
  while ((i = tpl.indexOf(sel + '{', i + 1)) >= 0) {
    const prev = tpl[i - 1];
    if (prev && !/[\s}\n]/.test(prev)) continue; // part of a longer selector
    out.push(tpl.slice(i + sel.length + 1, tpl.indexOf('}', i)));
  }
  return out;
};

test('the opening photos are hidden unless the opening animation is armed', () => {
  const base = rules('.hero-flash');
  assert.ok(base.length, 'the .hero-flash rule is there');
  assert.ok(base.some((r) => /display:\s*none/.test(r)), '.hero-flash is display:none by default');
  const armed = rules('.js-anim .hero-flash');
  assert.ok(armed.some((r) => /display:\s*block/.test(r)), '.js-anim .hero-flash shows them while the animation runs');
});

test('the animation still hides them when it ends', () => {
  assert.ok(tpl.includes("gsap.set(root.querySelector('.hero-flash'), { display: 'none' })"));
});
