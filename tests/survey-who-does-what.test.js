/**
 * Who does what in the website survey (asked for 2026-12-10): step 2 lists
 * only the stylists who offer a service of every kind picked in step 1, and
 * step 4 lists only the chosen stylist's services. Both read the app's own
 * answer (`/api/services`: each service's bookable stylists) through
 * window.__ssDoes in the static head, since a script inside the bundle never
 * runs. Until the app answers, everyone and everything is shown as before.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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

/** The static head's ss-prices script, run with a stand-in browser. */
function headDoes(p, feed) {
  const src = page(p).head.match(/<script id="ss-prices">\n([\s\S]*?)<\/script>/)[1];
  const window = { __ssServices: Promise.resolve(feed), dispatchEvent() {} };
  vm.runInNewContext(src, {
    window, document: { querySelectorAll: () => [] }, Promise, Event: class { },
    requestAnimationFrame() {}, MutationObserver: class { observe() {} }, fetch: () => Promise.reject(new Error('once')),
  });
  return { window, ready: new Promise((r) => { setImmediate(r); }) };
}

const FEED = { services: [
  { slug: 'womens-cut', stylists: ['dina', 'syd'] },
  { slug: 'mens-cut', stylists: ['dina', 'syd'] },
  { slug: 'balayage', stylists: ['dina'] },
  { slug: 'single-process', stylists: ['dina'] },
  { slug: 'eyebrow-wax', stylists: [] },
] };

test('__ssDoes: a stylist offers a service only if the app says so; unknown is yes', async () => {
  for (const p of PAGES) {
    const { window, ready } = headDoes(p, FEED);
    assert.equal(window.__ssDoes('syd', 'balayage'), true, `${p}: before the app answers, everything is shown`);
    await ready;
    assert.equal(window.__ssDoes('dina', 'balayage'), true, p);
    assert.equal(window.__ssDoes('syd', 'balayage'), false, `${p}: Sydaria does no color`);
    assert.equal(window.__ssDoes('syd', 'mens-cut'), true, p);
    assert.equal(window.__ssDoes('', 'balayage'), true, `${p}: first available: somebody does it`);
    assert.equal(window.__ssDoes('', 'eyebrow-wax'), false, `${p}: first available: nobody bookable does it`);
    assert.equal(window.__ssDoes('syd', ''), true, `${p}: a choice that is not one service ("Other")`);
    assert.equal(window.__ssDoes('syd', 'not-on-the-menu'), false, `${p}: a service the app did not list is nobody's`);
    assert.equal(window.__ssDoes('', 'not-on-the-menu'), false, p);
  }
});

/** The survey's own methods, from the template, on a stand-in component. */
function survey(p, window) {
  const { tpl } = page(p);
  const names = ['bkHid', 'bkSlugOf', 'bkStSlug', 'bkDoesVal', 'bkDoesCat', 'bkMine'];
  const src = names.map((n) => {
    const m = tpl.match(new RegExp(` {2}(${n}\\([^)]*\\) \\{.*\\})\\n`));
    assert.ok(m, `${p}: ${n} is in the template`);
    return m[1];
  }).join(',\n');
  const data = { cats: [
    ['Color', '', '', '', [['Single Process', '', 'single-process'], ['Balayage', '', 'balayage'], ['Other', '', 'Color (not sure yet)']]],
    ['Cuts', '', '', '', [["Women's Cut", '', 'womens-cut'], ["Men's Cut", '', 'mens-cut']]],
    ['AI Scalp Analysis', '', '', '', []],
  ] };
  return vm.runInNewContext(`({ bkData: data, ${src} })`, { window, data });
}

test('every page: step 2 shows who does every kind picked, step 4 only their services', async () => {
  for (const p of PAGES) {
    const { window, ready } = headDoes(p, FEED);
    await ready;
    window.__ssBkTeam = [{ slug: 'dina', name: 'Dina Lara' }, { slug: 'syd', name: 'Sydaria Davila' }];
    window.__ssServiceSlug = (v) => ({ 'single-process': 'single-process', balayage: 'balayage', 'womens-cut': 'womens-cut', 'mens-cut': 'mens-cut' })[v];
    const s = survey(p, window);
    assert.equal(s.bkDoesCat('Sydaria Davila', 'Color'), false, `${p}: Color is not hers ("Other" does not count)`);
    assert.equal(s.bkDoesCat('Sydaria Davila', 'Cuts'), true, p);
    assert.equal(s.bkDoesCat('Dina Lara', 'Color'), true, p);
    assert.equal(s.bkDoesCat('Sydaria Davila', 'AI Scalp Analysis'), true, `${p}: a kind with no services of its own`);
    assert.equal(s.bkDoesCat('Somebody New', 'Color'), true, `${p}: a name the app has not sent yet`);
    const color = data(p).cats[0][4];
    assert.deepEqual(s.bkMine('Dina Lara', color).map((o) => o[0]), ['Single Process', 'Balayage', 'Other'], p);
    assert.deepEqual(s.bkMine('First available', color).map((o) => o[0]), ['Single Process', 'Balayage', 'Other'], p);
    assert.deepEqual(s.bkMine('Sydaria Davila', color).map((o) => o[0]), ['Single Process', 'Balayage', 'Other'],
      `${p}: never an empty list: if none of a kind is theirs, all are shown`);
    window.__ssDoes = (st, slug) => !(st === 'syd' && slug === 'balayage');
    assert.deepEqual(s.bkMine('Sydaria Davila', color).map((o) => o[0]), ['Single Process', 'Other'], `${p}: only her services`);
  }
  function data(p) { return survey(p, {}).bkData; }
});

test('every page wires it in: the stylist list, the service lists, and choices that stop fitting are cleared', () => {
  for (const p of PAGES) {
    const { tpl, head } = page(p);
    assert.ok(head.includes('window.__ssDoes = function (stylist, slug)'), `${p}: the rule is in the static head`);
    assert.ok(tpl.includes('bkTeamList: this.bkTeam.filter((p, i) => i === 0 || b.cats.every(c => this.bkDoesCat(p[0], c))).map('),
      `${p}: step 2 lists only who does every kind picked`);
    assert.ok(tpl.includes('opts: this.bkMine(b.stylist, subs.filter(o => !this.bkHid(o))).map('), `${p}: step 4 lists their services`);
    assert.ok(tpl.includes("services: b.services.filter(v => this.bkDoesVal(n, v))"), `${p}: a new stylist drops services they do not offer`);
    assert.ok(tpl.includes('cats.every(c => this.bkDoesCat(s.bk.stylist, c))'), `${p}: a kind they do not offer clears the stylist`);
  }
});
