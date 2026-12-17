/**
 * The salon device's login in the console (Luis, 2026-12-16): how the owner
 * adds it, and what it sees. The server is what refuses it
 * (salon-device.integration.test.js); this keeps the screens from offering
 * what it would be refused. Read from the source; no browser, no database.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import { previewInvite, welcomeEmail } from '../api/_lib/email.js';

const html = fs.readFileSync(new URL('../staff/index.html', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const fnSrc = (name) => {
  const at = html.indexOf(`function ${name}(`);
  assert.ok(at > 0, `${name} is defined`);
  return html.slice(at, html.indexOf('\n}\n', at) + 2);
};
const between = (a, b) => html.slice(html.indexOf(a), html.indexOf(b, html.indexOf(a)));

test('the owner can give the role when adding or editing, never to a request to join', () => {
  for (const dlg of ['id="invNewDlg"', 'id="memberDlg"']) {
    assert.match(between(dlg, '</dialog>'), /<option value="device">Salon device<\/option>/, dlg);
  }
  const approve = html.match(/\['front_desk', 'stylist', 'manager', 'admin', 'owner'[^\]]*\]\.map/)?.[0];
  assert.ok(approve && !approve.includes('device'), 'a request to join is a person');
  assert.match(html, /const ROLE_LABEL = \{[^}]*device: 'Salon device'/);
});

test('adding it asks for no phone and no pay', () => {
  const row = { hidden: false, classList: { toggle: (k, on) => { row.hidden = on; } } };
  const pay = { hidden: false, querySelectorAll: () => [] };
  const el = { role: { value: 'device' }, payType: { value: '' }, name: {} };
  const noteEl = { hidden: true };
  const subEl = {};
  const $ = (id) => ({ invNewForm: { elements: el }, invPay: pay, invPhoneRow: row, invDeviceNote: noteEl, invSub: subEl })[id];
  // eslint-disable-next-line no-new-func
  const paint = new Function('$', 'me', `${fnSrc('paintInvitePay')}; return paintInvitePay;`)($, { salon: { checkout: true } });
  paint();
  assert.deepEqual([row.hidden, pay.hidden, noteEl.hidden], [true, true, false]);
  assert.doesNotMatch(subEl.textContent, /texts/, 'it has no mobile');
  el.role.value = 'stylist';
  paint();
  assert.deepEqual([row.hidden, pay.hidden, noteEl.hidden], [false, false, true], 'and back for a person');
  assert.match(subEl.textContent, /emails and texts them/);
});

test('on the device: one settings page, every stylist to choose, nobody greeted by its name', () => {
  assert.match(html, /body\.device :is\(#setSeg, #view-clients \.cl-bulk\) \{ display: none; \}/);
  assert.match(html, /classList\.toggle\('device', Boolean\(me\.user\.device\)\)/);
  assert.match(fnSrc('showSetting'), /if \(me\?\.user\?\.device\) name = 'me'/);
  assert.match(fnSrc('go'), /me\?\.user\?\.device && .*setTab = 'me'; name = 'settings'/);
  assert.match(fnSrc('fillStylistFilter'), /!me\?\.user\?\.seesAll/);
  // eslint-disable-next-line no-new-func
  const hello = (user) => new Function('me', 'salonClock', 'partOfDay', `${fnSrc('homeHello')}; return homeHello();`)(
    { user }, () => ({ hour: 9 }), () => 'morning');
  assert.equal(hello({ name: 'Salon Front Desk', device: true }), 'Good morning');
  assert.equal(hello({ name: 'Dina Lara' }), 'Good morning, Dina');
});

test('its email says what it opens and what it does not, with no profile to set up', () => {
  const args = { name: 'Salon Front Desk', email: 'zz-desk@example.com', link: 'https://app.synergysalon.com/invite?t=zz', expiresDays: 7, invitedBy: 'Dina Lara', device: true };
  const shop = { name: 'Synergy Salon', website: 'https://synergysalon.com' };
  for (const stage of [null, 'invite']) {
    const e = welcomeEmail({ ...args, stage }, shop);
    assert.match(e.subject, /salon device/);
    assert.match(e.text, /every stylist/);
    assert.ok(e.text.includes(args.link));
    assert.doesNotMatch(e.text, /photo|your services|Google Calendar|Hi Salon/i);
  }
  assert.match(welcomeEmail({ ...args, stage: 'invite' }, shop).text, /earlier one no longer works/);
  // Rebuilt for Email History: never the link.
  assert.ok(!previewInvite(args, shop).html.includes('/invite?t='));
});
