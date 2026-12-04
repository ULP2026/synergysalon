/**
 * Starting prices where clients and the owner see them (ClickUp 1k58pwrdan3):
 * the nine website pages, their booking survey, the Pricing page, the app's
 * own booking page and Settings, Salon. A new design export drops what is in
 * the nine pages, so this is also the list to put back.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const PAGES = ['index', 'hair-color-valrico', 'haircuts-valrico', 'hair-treatments-valrico', 'hair-styling-valrico',
  'hair-salon-riverview', 'hair-salon-brandon', 'hair-salon-fishhawk', 'scalp-analysis-valrico'];
const page = (p) => {
  const html = read(`${p}.html`);
  const tpl = JSON.parse(html.match(/<script type="__bundler\/template">([\s\S]*?)<\/script>/)[1]);
  return { html, tpl, head: html.slice(0, html.indexOf('</head>')) };
};

test('every page has Pricing in its menu, its phone menu and its footer', () => {
  for (const p of PAGES) {
    const { tpl } = page(p);
    assert.ok(tpl.includes('<li><a class="nav-link" href="/pricing">Pricing</a></li>'), `${p}: menu`);
    assert.ok(tpl.includes('<li><a class="dlink" href="/pricing">Pricing</a></li>'), `${p}: phone menu`);
    assert.ok(/class="fbottom">[\s\S]*?<a href="\/pricing">Pricing<\/a>/.test(tpl), `${p}: footer`);
  }
});

test('the survey offers every service the salon does online, and the server knows each one', () => {
  const enquiry = read('api/enquiry.js');
  for (const p of PAGES) {
    const { html, tpl } = page(p);
    const from = tpl.indexOf('bkData = {');
    const data = vm.runInNewContext(`(${tpl.slice(from + 9, tpl.indexOf('\n  };', from) + 4)})`);
    const kinds = Object.fromEntries(data.cats.map((c) => [c[0], c[4].map((o) => o[2] || o[0])]));
    assert.ok(kinds.Color.includes('Corrective color'), `${p}: Corrective Color can be booked`);
    assert.ok(kinds.Color.includes('Gloss or toner'), p);
    assert.equal(kinds.Color.at(-1), 'Color (other, not sure yet)', 'Other stays last');
    assert.deepEqual([...kinds.Skin], ['Eyebrow Wax', 'Lip Wax'], p);
    const slugs = vm.runInNewContext(`(${html.match(/var SERVICE_SLUG = (\{[\s\S]*?\n  \});/)[1]})`);
    const server = vm.runInNewContext(`(${enquiry.match(/const SERVICE_BY_LABEL = (\{[\s\S]*?\n\});/)[1]})`);
    for (const label of Object.values(kinds).flat()) {
      if (/not sure yet/.test(label)) continue;
      const k = label.toLowerCase();
      assert.ok(slugs[k], `${p}: the page knows ${label}`);
      assert.equal(server[k], slugs[k], `the server books ${label} as the page does`);
    }
    for (const c of data.cats) assert.ok(tpl.includes(`.bk-cic.${c[2]}{`), `${p}: ${c[0]} has its icon`);
  }
});

test('no price is written in the survey or the service cards: they ask the app', () => {
  for (const p of PAGES) {
    const { tpl, head } = page(p);
    assert.ok(head.includes('<script id="ss-prices">'), `${p}: the price script is in the static head`);
    assert.ok(head.includes('window.__ssServiceSlug'), `${p}: the survey can match a choice to its service`);
    assert.ok(tpl.includes('<sc-if value="{{ o.price }}"><span class="bk-price">{{ o.price }}</span></sc-if>'), `${p}: survey`);
    assert.ok(tpl.includes('Starting prices. The final price can change with add-ons and hair length.'), `${p}: the note`);
    assert.ok(tpl.includes("window.addEventListener('ss-prices'"), `${p}: redraws when prices arrive`);
    for (const m of tpl.matchAll(/<p class="sv-price" data-ss-price="([^"]*)"([^>]*)>([^<]*)<\/p>/g)) {
      assert.equal(m[3], '', `${p}: ${m[1]} is filled in by the app`);
      assert.match(m[2], /hidden/, 'hidden until it is');
    }
  }
  const cards = [...page('index').tpl.matchAll(/data-ss-price="([^"]*)"/g)].map((m) => m[1]);
  for (const s of ['balayage', 'partial-highlights full-highlights', 'corrective-color', 'keratin-and-brazilian-blowout', 'bond-repair',
    'womens-cut', 'mens-cut', 'kids-cut', 'bang-trim', 'blowouts shampoo-blowout', 'special-event']) assert.ok(cards.includes(s), s);
});

/** The page's script with a stand-in browser: what it would write. */
function run(feed) {
  const src = page('index').head.match(/<script id="ss-prices">\n([\s\S]*?)<\/script>/)[1];
  const window = { __ssServices: Promise.resolve(feed), dispatchEvent() {} };
  const document = { querySelectorAll: () => [], addEventListener() {} };
  vm.runInNewContext(src, {
    window, document, Promise, Event: class { }, requestAnimationFrame() {}, MutationObserver: class { observe() {} },
    fetch: () => Promise.reject(new Error('the page asks once')),
  });
  run.window = window;
  return new Promise((r) => { setImmediate(() => r(window.__ssPriceOf)); });
}

test('the words: "Starting at", whole dollars or cents, per hour, and nothing where there is no price', async () => {
  const of = await run({ salon: { showPrices: true }, services: [
    { slug: 'a', startingAt: 65, priceUnit: 'visit' }, { slug: 'b', startingAt: 48.5, priceUnit: 'visit' },
    { slug: 'c', startingAt: 90, priceUnit: 'hour' }, { slug: 'd', startingAt: null, priceUnit: 'visit' },
  ] });
  assert.equal(of('a'), 'Starting at $65');
  assert.equal(of('b'), 'Starting at $48.50');
  assert.equal(of('c'), 'Starting at $90 per hour');
  assert.equal(of('d'), '');
  assert.equal(of('nothing'), '');
  assert.equal(of('a b'), 'Starting at $48.50', 'a card for two services shows the lower');
  assert.equal(of('a d'), 'Starting at $65');
});

test('a feed with no prices, or none at all, writes nothing', async () => {
  assert.equal((await run(null))('a'), '');
  assert.equal((await run({ services: [{ slug: 'a', startingAt: null }] }))('a'), '');
});

test('/pricing is its own page, with no price typed in it', () => {
  assert.ok(existsSync(new URL('../pricing.html', import.meta.url)));
  const html = read('pricing.html');
  assert.match(html, /<title>Synergy Salon<\/title>/);
  assert.match(html, /<link rel="canonical" href="https:\/\/synergysalon\.com\/pricing">/);
  assert.ok(!/noindex/.test(html));
  assert.ok(!/\$\d/.test(html), 'no dollar amount in the page');
  assert.match(html, /Starting prices\. The final price can change with add-ons and hair length\./);
  assert.match(html, /\/api\/services/);
  assert.match(read('sitemap.xml'), /https:\/\/synergysalon\.com\/pricing</);
});

// The header was a plain bar of its own, so the page looked like another site
// (RJ, 2026-12-04). It is a copy of the home page's, because the home page is a
// bundle and this page is not: when one changes, this fails until both do.
test('/pricing has the home page\'s first screen: its header, menus, soonest opening, title, chair and Call button', () => {
  const html = read('pricing.html');
  const { tpl, head } = page('hair-color-valrico');
  const links = (s) => [...s.matchAll(/<a [^>]*?href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)]
    .map((m) => [m[1].replace(/^#/, '/#'), m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()]);
  for (const [from, to] of [['<div class="util-bar">', '</nav>'], ['<div class="drawer', '<p class="drawer-meta">']]) {
    const part = (s) => s.slice(s.indexOf(from), s.indexOf(to, s.indexOf(from)));
    assert.ok(links(part(html)).length > 2, from);
    assert.deepEqual(links(part(html)), links(part(tpl)), from);
  }
  assert.ok(html.includes('<a class="nav-link" href="/pricing" aria-current="page">Pricing</a>'));
  const photo = page('index').tpl.match(/<img class="hero-bg" src="([^"]+)"/)[1];
  assert.ok(html.includes(`<img class="hero-bg" src="${photo}"`), 'the home page\'s photo');
  // The whole first screen, not the header alone (RJ, 2026-12-04): the badge,
  // the chair in front of the title, the rating and the Call button.
  const home = page('index').tpl;
  for (const re of [/<p class="hero-badge[\s\S]*?<\/p>/, /<img class="hero-front" src="[^"]+"/, /<a class="greviews"[\s\S]*?<\/a>/, /<p class="hero-now"[\s\S]*?<\/p>/, /<a class="btn pill btn-xl hero-bk"[^>]*>/]) {
    assert.equal(html.match(re)?.[0], home.match(re)[0], String(re));
  }
  assert.equal(html.match(/<h1[ >]/g).length, 1);
  assert.match(html, /window\.__ssHours = /, 'open or closed now comes from the Hours of Operation');
  const soonest = (s) => s.match(/<script id="ss-earliest">[\s\S]*?<\/script>/)[0];
  assert.equal(soonest(html), soonest(head));
  assert.ok(!/\{\{|sc-camel|header class="site"/.test(html), 'nothing left of the old bar or the design tool');
});

test('the app\'s own booking page shows the same starting price', () => {
  const html = read('shop/index.html');
  assert.ok(!/s\.price\b|service\.price\b/.test(html), 'not the menu\'s old price');
  assert.match(html, /Starting at /);
  assert.match(html, /startingAt/);
  assert.match(html, /per hour/);
});

test('Settings, Salon: the owner switches prices on and marks a service per hour', () => {
  const html = read('staff/index.html');
  assert.match(html, /Prices clients see/);
  assert.match(html, /\/api\/staff\/business\?prices=1/);
  assert.match(html, /showPrices:/);
  assert.match(html, /priceUnit: \{ slug:/);
  for (const en of ['Prices clients see', 'Show starting prices to clients', 'Per visit', 'Per hour', 'No price yet']) {
    assert.ok(html.includes(`'${en}': '`), `${en} has Spanish`);
  }
  assert.match(read('api/_lib/karen-knowledge.js'), /Prices clients see/);
});

/**
 * Updos (slug special-event) stays out of online booking until a stylist who
 * can be booked online offers it (Luis, 2026-12-03), and comes back by itself.
 */
test('the survey hides Updos until somebody bookable offers it', async () => {
  const hidden = async (feed) => { await run(feed); return run.window.__ssHidden; };
  const none = await hidden({ services: [{ slug: 'special-event', stylists: [] }, { slug: 'balayage', stylists: [] }] });
  assert.equal(none('special-event'), true, 'nobody offers it');
  assert.equal(none('balayage'), false, 'no other service is ever hidden by this');
  const one = await hidden({ services: [{ slug: 'special-event', stylists: ['zz-stylist'] }] });
  assert.equal(one('special-event'), false, 'back as soon as somebody does');
  assert.equal((await hidden(null))('special-event'), true, 'and hidden when the app does not answer');
});

test('all nine pages leave a hidden service out of the options they draw', () => {
  for (const p of PAGES) {
    const { tpl, head } = page(p);
    assert.ok(head.includes("var WHEN_OFFERED = ['special-event'];"), `${p}: the rule is in the static head`);
    assert.ok(tpl.includes('opts: subs.filter(o => !this.bkHid(o)).map('), `${p}: the options are filtered`);
    const src = tpl.match(/ {2}(bkHid\(o\) \{.*\})\n/)[1];
    const hid = (window, o) => vm.runInNewContext(`({ ${src} }).bkHid(o)`, { window, o });
    const w = { __ssServiceSlug: (v) => (v === 'Updos' ? 'special-event' : 'x'), __ssHidden: (s) => s === 'special-event' };
    assert.equal(hid(w, ['Updos', 'Weddings']), true, p);
    assert.equal(hid(w, ['Blowout', 'Smooth']), false, p);
    assert.ok(!tpl.includes('Blowouts, updos and consultations'), `${p}: the Styling card does not promise updos`);
  }
});

test("the app's own booking page leaves out a service nobody can be booked for", () => {
  const src = read('shop/index.html').match(/ {2}(function bookable\(list\) \{[\s\S]*?\n {2}\})/)[1];
  const bookable = vm.runInNewContext(`(${src})`);
  const slugs = (l) => [...bookable(l)].map((s) => s.slug);
  assert.deepEqual(slugs([{ slug: 'a', stylists: ['z'] }, { slug: 'b', stylists: [] }]), ['a']);
  assert.deepEqual(slugs([{ slug: 'a', stylists: [] }, { slug: 'b', stylists: [] }]), ['a', 'b'],
    'a shop with nobody bookable yet keeps its menu, as before');
  assert.deepEqual(slugs([]), []);
});
