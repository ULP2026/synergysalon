/**
 * The website's booking switch as it is really set (Luis, 2026-12-17:
 * "TURN OFF ALL SYNERGYSALON ONLINE BOOKING"). The flag and the notice on the
 * pages move together: one without the other walks a guest through the whole
 * survey and then refuses them, or hides a booking form that works.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
const ON = /^export const ONLINE_BOOKING = true;/m.test(read('api/_lib/config.js'));
const PAGES = ['index', 'hair-color-valrico', 'haircuts-valrico', 'hair-treatments-valrico', 'hair-styling-valrico',
  'hair-salon-riverview', 'hair-salon-brandon', 'hair-salon-fishhawk', 'scalp-analysis-valrico'];

test('every page with the booking popup shows the call notice exactly while booking is off', () => {
  for (const p of PAGES) {
    const html = read(`${p}.html`);
    const at = html.indexOf('<script id="ss-booking-paused">');
    assert.equal(at >= 0, !ON, `${p}: ONLINE_BOOKING is ${ON}`);
    // In the static head, before the booking script: one in the bundle never runs.
    if (at >= 0) assert.ok(at < html.indexOf('window.__ssBooking)') && at < html.indexOf('__bundler/template'), `${p}: the notice comes first`);
  }
});

test('with the switch off the server books nobody, from a page or by the API', { skip: ON || !process.env.DATABASE_URL }, () => {
  // A process of its own, where guard.js leaves the switch as it is set.
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { randomUUID } from 'node:crypto';
    import book from './api/book.js';
    import { pool, transaction } from './api/_lib/db.js';
    const { rows: [t] } = await pool().query("SELECT slug FROM tenants WHERE slug = 'synergy'");
    process.env.DEFAULT_TENANT = t.slug;
    const before = (await pool().query('SELECT count(*)::int AS n FROM appointments')).rows[0].n;
    const out = await new Promise((done) => {
      const res = { statusCode: 200, setHeader() {}, writeHead(c) { this.statusCode = c; return this; }, status(c) { this.statusCode = c; return this; },
        end(b) { done({ status: this.statusCode, body: String(b || '') }); } };
      book({ method: 'POST', url: '/api/book', headers: { host: 'synergysalon.com', 'content-type': 'application/json' }, body: { service: 'womens-cut', start: '2030-01-01T15:00:00Z', name: 'ZZ ' + randomUUID(), email: 'zz@example.com', phone: '8135550100' } }, res);
    });
    const after = (await pool().query('SELECT count(*)::int AS n FROM appointments')).rows[0].n;
    console.log(JSON.stringify({ ...out, made: after - before }));
    await pool().end();
  `], { cwd: new URL('..', import.meta.url), env: { ...process.env, ONLINE_BOOKING_AS_SET: '1' }, encoding: 'utf8' });
  const got = JSON.parse(r.stdout.trim().split('\n').pop() || '{}');
  assert.equal(got.status, 503, r.stderr);
  assert.match(got.body, /Please call the salon to book/);
  assert.equal(got.made, 0);
});
