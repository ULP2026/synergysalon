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
 * to match that text matches something else (CLAUDE.md).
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
  var CARD_HELD = 'Your time is held for a few more minutes. Press Book Me Now! to add your card.';
  function cardStep(ok, d) {
    if (ok && d && typeof d.cardUrl === 'string' && (d.cardUrl.charAt(0) === '/' || d.cardUrl.indexOf('http') === 0)) {
      cardInline(d);
      return true;
    }
    if (ok && d && d.ref && typeof d.cardOfferUrl === 'string') {
      cardOffer(d);
      return true;
    }
    if (d && (d.bookingError === 'card_unavailable' || d.code === 'card_unavailable')) {
      answer({ ok: false, error: CARD_DOWN });
      return true;
    }
    return false;
  }

  // The card form inside the popup (2026-12-11, asked for by RJ: "I don't
  // want this on the next page"). Stripe's own Checkout, embedded, over the
  // popup in a layer of its own (the template redraws the popup and drops
  // anything put inside it). Saved, it is confirmed through the manage API
  // by the same return the page uses, and only then is the popup answered,
  // so "You're booked!" and the confetti come with a saved card. Anything
  // wrong on the way (no publishable key, Stripe.js not loading, an old
  // browser) and the guest goes to the page (d.cardUrl), as before.
  var stripeJs = null;
  function loadStripe() {
    if (window.Stripe) return Promise.resolve(window.Stripe);
    if (stripeJs) return stripeJs;
    stripeJs = new Promise(function (ok, no) {
      var s = document.createElement('script');
      s.src = 'https://js.stripe.com/v3/';
      s.onload = function () { if (window.Stripe) ok(window.Stripe); else no(new Error('no Stripe')); };
      s.onerror = function () { stripeJs = null; no(new Error('Stripe.js did not load')); };
      document.head.appendChild(s);
    });
    return stripeJs;
  }
  function toPage(d) { closeCard(); window.location.href = d.cardUrl; }
  var cardLayer = null;
  function cardKey(e) {
    if (e.key === 'Escape' && cardLayer) {
      e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
      cardLayer.out();
    }
  }
  function closeCard() {
    if (!cardLayer) return;
    try { if (cardLayer.form) cardLayer.form.destroy(); } catch (e) { /* already gone */ }
    if (cardLayer.parentNode) cardLayer.parentNode.removeChild(cardLayer);
    window.removeEventListener('keydown', cardKey, true);
    cardLayer = null;
  }
  // Back to the popup, which is told why it is still on its last step (in
  // place of its own 20-second "couldn't reach the salon"); Book Me Now!
  // opens the form again for the same held time.
  function cardBack() {
    closeCard();
    answer({ ok: false, error: CARD_HELD });
  }
  function cardWhen(d) {
    var at = d.startsAt ? new Date(d.startsAt) : null;
    if (!at || isNaN(at.getTime())) return '';
    var day = at.toLocaleDateString('en-US', { timeZone: 'America/New_York', weekday: 'long', month: 'long', day: 'numeric' });
    var time = at.toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' });
    return day + ' at ' + time;
  }
  // The card asked for, or only offered (cardOffer below): the
  // same layer, whose way out is then Skip for now, at the top where a phone
  // shows it without scrolling past the form, and again under it.
  function cardShell(d, optional) {
    closeCard();
    var out = optional ? optional.skip : cardBack;
    var layer = document.createElement('div');
    layer.id = 'ss-card-layer';
    layer.setAttribute('role', 'dialog');
    layer.setAttribute('aria-modal', 'true');
    layer.setAttribute('aria-label', optional ? 'Save a card for your visit (optional)' : 'Save a card to finish booking');
    layer.style.cssText = 'position:fixed;inset:0;z-index:2147483000;background:rgba(22,20,48,.6);display:flex;align-items:flex-start;justify-content:center;overflow-y:auto;-webkit-overflow-scrolling:touch;padding:24px 12px;box-sizing:border-box';
    var card = document.createElement('div');
    card.style.cssText = 'background:#fff;border-radius:20px;width:100%;max-width:46rem;margin:auto 0;padding:20px 20px 16px;box-sizing:border-box;box-shadow:0 24px 60px rgba(20,18,60,.35);color:#1c1b3a;font-family:"Geist Variable",Geist,system-ui,sans-serif';
    var head = document.createElement('div');
    head.style.cssText = 'display:flex;align-items:flex-start;justify-content:space-between;gap:12px';
    var title = document.createElement('h2');
    title.textContent = optional ? 'Save a card for your visit (optional)' : 'Save a card to finish booking';
    title.style.cssText = 'margin:0;font-size:1.375rem;line-height:1.25;font-weight:700;color:#23236b';
    var back = document.createElement('button');
    back.type = 'button';
    back.className = 'ss-card-close';
    if (!optional) back.setAttribute('aria-label', 'Back to your booking');
    back.textContent = optional ? 'Skip for now' : '\\u00d7';
    back.style.cssText = 'flex:none;width:40px;height:40px;border-radius:50%;border:0;background:#eef0fb;color:#23236b;font-size:22px;line-height:1;cursor:pointer';
    if (optional) back.style.cssText = 'flex:none;min-height:40px;padding:0 16px;border-radius:999px;border:0;background:#eef0fb;color:#23236b;font-family:inherit;font-size:.9375rem;font-weight:600;line-height:1;white-space:nowrap;cursor:pointer';
    back.onclick = out;
    head.appendChild(title);
    head.appendChild(back);
    var line = document.createElement('p');
    var when = cardWhen(d);
    line.textContent = (d.stylist ? 'With ' + d.stylist : 'Your visit') + (when ? ', ' + when : '') + '. Your card is not charged now.';
    if (optional) line.textContent = 'You are booked' + (d.stylist ? ' with ' + d.stylist : '') + (when ? ', ' + when : '') + '. Save a card now and it is ready when you pay at the salon. It is not charged now.';
    line.style.cssText = 'margin:6px 0 14px;font-size:.9375rem;line-height:1.45;color:#4a4a63';
    var slot = document.createElement('div');
    slot.className = 'ss-card-form';
    slot.style.cssText = 'min-height:320px';
    var foot = document.createElement('p');
    foot.style.cssText = 'margin:12px 0 0;font-size:.8125rem;color:#6b6b80;text-align:center';
    if (optional) {
      var skip = document.createElement('button');
      skip.type = 'button';
      skip.className = 'ss-card-skip';
      skip.textContent = 'Skip for now';
      skip.style.cssText = 'border:0;background:none;padding:10px 16px;font:inherit;font-size:.9375rem;font-weight:600;color:#3b3f9e;text-decoration:underline;cursor:pointer';
      skip.onclick = out;
      foot.appendChild(skip);
    } else {
      var alt = document.createElement('a');
      alt.href = d.cardUrl;
      alt.textContent = 'Finish on a secure page instead';
      alt.style.cssText = 'color:#3b3f9e';
      foot.appendChild(document.createTextNode('Trouble with the card form? '));
      foot.appendChild(alt);
    }
    card.appendChild(head);
    card.appendChild(line);
    card.appendChild(slot);
    card.appendChild(foot);
    layer.appendChild(card);
    document.body.appendChild(layer);
    window.addEventListener('keydown', cardKey, true);
    layer.out = out;
    cardLayer = layer;
    back.focus();
    return layer;
  }
  function cardInline(d) {
    var link;
    try { link = new URL(d.cardUrl, window.location.href); } catch (e) { toPage(d); return; }
    var ref = link.searchParams.get('ref'), tok = link.searchParams.get('t');
    if (!ref || !tok || typeof Promise === 'undefined') { toPage(d); return; }
    var api = '/api/appointment?ref=' + encodeURIComponent(ref) + '&t=' + encodeURIComponent(tok);
    fetch(api, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'card-inline' }),
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (b) { return { ok: r.ok, b: b || {} }; });
    }).then(function (res) {
      if (res.b.code === 'card_unavailable') { answer({ ok: false, error: CARD_DOWN }); return null; }
      if (!res.ok || !res.b.clientSecret || !res.b.publishableKey) { toPage(d); return null; }
      return loadStripe().then(function (S) {
        var stripe = S(res.b.publishableKey);
        if (!stripe || typeof stripe.initEmbeddedCheckout !== 'function') { toPage(d); return null; }
        var layer = cardShell(d);
        return stripe.initEmbeddedCheckout({
          fetchClientSecret: function () { return Promise.resolve(res.b.clientSecret); },
          onComplete: function () { cardDone(d, api, res.b.sessionId, link); },
        }).then(function (form) {
          if (cardLayer !== layer) { form.destroy(); return; }
          layer.form = form;
          form.mount(layer.querySelector('.ss-card-form'));
        });
      });
    }).catch(function () { toPage(d); });
  }
  // Saved in the form: the manage API reads the card from Stripe's copy of
  // the session (the webhook does too, whichever comes first). Asked a few
  // times, since Stripe may take a moment; if it never says saved, the page
  // finishes it, with the same session.
  function cardDone(d, api, sessionId, link) {
    var slot = cardLayer && cardLayer.querySelector('.ss-card-form');
    if (slot) slot.style.opacity = '.5';
    var tries = 0;
    (function ask() {
      tries += 1;
      fetch(api + '&card=saved&cs=' + encodeURIComponent(sessionId)).then(function (r) { return r.json(); }).then(function (b) {
        if (b && b.cardSaved) {
          closeCard();
          if (typeof window.gtag === 'function') window.gtag('event', 'booking_complete', { booking_ref: d.ref || undefined });
          answer({ ok: true, ref: d.ref || null, saved: true, stylist: d.stylist || null, calendar: d.calendar || null });
          return;
        }
        throw new Error('not saved yet');
      }).catch(function () {
        if (tries < 6) { setTimeout(ask, 1500); return; }
        link.searchParams.set('card', 'saved');
        link.searchParams.set('cs', sessionId);
        closeCard();
        window.location.href = link.toString();
      });
    })();
  }

  // Offered, not asked for (RJ, 2026-12-17): the stylist's no-show policy is
  // off, so the visit is booked already, and its confirmation sent, before
  // the form opens. Skipped, saved, or the form not there at all, the popup
  // is answered as booked, once; nothing here may say otherwise.
  function cardOffer(d) {
    var told = false, api;
    if (typeof window.gtag === 'function') {
      window.gtag('event', 'booking_complete', { service: current().services.join(' + '), booking_ref: d.ref });
    }
    function booked() {
      if (told) return;
      told = true;
      closeCard();
      answer({ ok: true, ref: d.ref, saved: true, stylist: d.stylist || null, calendar: d.calendar || null });
    }
    try {
      var link = new URL(d.cardOfferUrl, window.location.href);
      api = '/api/appointment?ref=' + encodeURIComponent(link.searchParams.get('ref')) + '&t=' + encodeURIComponent(link.searchParams.get('t'));
    } catch (e) { booked(); return; }
    // A slow form must not leave them wondering whether they are booked.
    var slow = setTimeout(booked, 9000);
    fetch(api, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'card-offer' }),
    }).then(function (r) {
      if (!r.ok) throw new Error('no card form');
      return r.json();
    }).then(function (b) {
      return loadStripe().then(function (S) {
        return S(b.publishableKey).initEmbeddedCheckout({
          fetchClientSecret: function () { return Promise.resolve(b.clientSecret); },
          onComplete: function () { cardKept(api, b.sessionId, booked); },
        });
      });
    }).then(function (form) {
      if (told) { form.destroy(); return; }
      clearTimeout(slow);
      var layer = cardShell(d, { skip: booked });
      layer.form = form;
      form.mount(layer.querySelector('.ss-card-form'));
    }).catch(function () { clearTimeout(slow); booked(); });
  }
  // Finished in the form: the manage API reads the card from Stripe and keeps
  // it. Stripe's webhook does the same, so after a few tries they go on.
  function cardKept(api, sessionId, then) {
    var slot = cardLayer && cardLayer.querySelector('.ss-card-form');
    if (slot) slot.style.opacity = '.5';
    var tries = 0;
    (function ask() {
      tries += 1;
      fetch(api + '&card=saved&cs=' + encodeURIComponent(sessionId)).then(function (r) { return r.json(); }).then(function (b) {
        if (b && b.cardSaved) { then(); return; }
        throw new Error('not saved yet');
      }).catch(function () { if (tries < 4) setTimeout(ask, 1500); else then(); });
    })();
  }

  // What the guest agrees to, said under Book Me Now! while the stylist they
  // chose is one the policy covers, in the words /api/services gives (the
  // same as Stripe's page shows). Asked for once, when the last step first
  // shows. "First available" may be given a covered stylist, so the line
  // shows then too. The template redraws the popup and drops anything added
  // to it, so, as with ss-bk-polish, the line is put back whenever it goes.
  var cardPolicy;   // undefined: not asked yet; null: no policy
  // Who the server booked (enquiry.js stylistSlug): first available's stylist.
  var bookedSlug = null;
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
      line.style.cssText = 'margin:0;padding:0 1.5rem 1.25rem;font-size:.8125rem;line-height:1.45;color:#5b5b6b;text-align:center';
    }
    if (line.previousElementSibling !== foot) foot.insertAdjacentElement('afterend', line);
    // The chosen stylist's own fee when they have one (Luis, 2026-12-01);
    // the salon's words for first available, whose stylist is not known yet.
    var words = (cardPolicy.consentBy && cardPolicy.consentBy[stylistSlug() || bookedSlug]) || cardPolicy.consentText;
    if (line.textContent !== words) line.textContent = words;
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
