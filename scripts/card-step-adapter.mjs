#!/usr/bin/env node
/**
 * Puts the card-on-file step into the booking adapter of every page with the
 * popup (the pages that answer `ss-bk-confirm`). Run from the repo root:
 *
 *   node scripts/card-step-adapter.mjs
 *
 * Safe to run again, and meant to be after a merge or a new design export:
 * the block between its markers is replaced whole, and the one-line hook in
 * send() is added only where it is missing. Plain string operations only:
 * the pages' templates escape every `</` as `</`, and a RegExp written
 * to match that text matches something else (docs/app-notes.md).
 *
 * The adapter lives in each page's static head, never in its template: a
 * script inside the template never runs, and an export would drop it.
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';

const START = '  // ss-card-step:start';
const END = '  // ss-card-step:end';
const BEFORE = '  var finishPending = null;';
const READ = '      var d = res.d;';
const ANSWER = '      answer(res.ok ? { ok: true, ref:';
const HOOK = '      if (cardStep(res.ok, d)) return;';

const BLOCK = `${START}
  // Card on file (2026-11-25). A booking under the salon's no-show policy is
  // only held until a card is saved, so the server answers Book Me Now! with
  // the card step (cardUrl) instead of a confirmation: the guest goes there,
  // and the popup is never answered, so it throws no confetti for a booking
  // that is not confirmed. When the card step cannot be offered the guest is
  // told to call the salon's own number.
  var CARD_DOWN = 'Online booking is unavailable right now. Please call 813.654.2055.';
  function cardStep(ok, d) {
    if (ok && d && typeof d.cardUrl === 'string' && (d.cardUrl.charAt(0) === '/' || d.cardUrl.indexOf('http') === 0)) {
      window.location.href = d.cardUrl;
      return true;
    }
    if (d && (d.bookingError === 'card_unavailable' || d.code === 'card_unavailable')) {
      answer({ ok: false, error: CARD_DOWN });
      return true;
    }
    return false;
  }

  // What the guest agrees to, said under Book Me Now! while the stylist they
  // chose is one the policy covers, in the words /api/services gives (the
  // same as Stripe's page shows). Asked for once, when the last step first
  // shows. "First available" may be given a covered stylist, so the line
  // shows then too. The template redraws the popup and drops anything added
  // to it, so, as with ss-bk-polish, the line is put back whenever it goes.
  var cardPolicy;   // undefined: not asked yet; null: no policy
  function askCardPolicy() {
    cardPolicy = null;
    fetch('/api/services').then(function (r) { return r.json(); }).then(function (d) {
      cardPolicy = (d && d.salon && d.salon.cardPolicy) || null;
    }).catch(function () { cardPolicy = null; });
  }
  function cardCovered() {
    if (!cardPolicy || !cardPolicy.consentText) return false;
    var list = cardPolicy.stylists;
    if (!list) return true;
    var slug = stylistSlug();
    return slug ? list.indexOf(slug) >= 0 : list.length > 0;
  }
  setInterval(function () {
    var cta = document.querySelector('.bk-modal .bk-next.bk-cta');
    var line = document.getElementById('ss-bk-consent');
    if (cta && cardPolicy === undefined) askCardPolicy();
    if (!cta || !cardCovered()) { if (line) line.remove(); return; }
    var foot = cta.closest('.bk-foot') || cta;
    if (!line) {
      line = document.createElement('p');
      line.id = 'ss-bk-consent';
      line.style.cssText = 'margin:.625rem 0 0;font-size:.8125rem;line-height:1.45;color:#5b5b6b;text-align:center';
    }
    if (line.previousElementSibling !== foot) foot.insertAdjacentElement('afterend', line);
    if (line.textContent !== cardPolicy.consentText) line.textContent = cardPolicy.consentText;
  }, 400);
${END}
`;

function patch(html) {
  const crlf = html.includes('\r\n');
  const eol = (s) => (crlf ? s.split('\n').join('\r\n') : s);
  const nl = crlf ? '\r\n' : '\n';
  let out = html;

  const s = out.indexOf(START);
  if (s >= 0) {
    const e = out.indexOf(END, s);
    if (e < 0) throw new Error('card step start marker without its end');
    const after = out.indexOf(nl, e) + nl.length;
    out = out.slice(0, s) + eol(BLOCK) + out.slice(after);
  } else {
    const at = out.indexOf(BEFORE);
    if (at < 0 || out.indexOf(BEFORE, at + 1) >= 0) throw new Error('the adapter anchor is missing or not unique');
    out = out.slice(0, at) + eol(BLOCK) + nl + out.slice(at);
  }

  // Straight after the reply is read: before the analytics event too, so a
  // booking only held for its card is not counted as a completed booking.
  if (!out.includes(HOOK)) {
    const at = out.indexOf(READ);
    if (at < 0 || out.indexOf(READ, at + 1) >= 0) throw new Error("send()'s reply line is missing or not unique");
    if (out.indexOf(ANSWER, at) < 0) throw new Error("send()'s answer line is not after its reply line");
    const end = at + READ.length;
    out = out.slice(0, end) + nl + HOOK + out.slice(end);
  }
  return out;
}

const pages = readdirSync('.').filter((f) => f.endsWith('.html') && readFileSync(f, 'utf8').includes('ss-bk-confirm'));
for (const page of pages) {
  const before = readFileSync(page, 'utf8');
  const after = patch(before);
  if (after !== before) writeFileSync(page, after);
  console.log(`${after === before ? 'unchanged' : 'patched  '} ${page}`);
}
