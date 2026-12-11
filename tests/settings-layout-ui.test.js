/**
 * Settings as Luis laid it out in his final review (recording of
 * 2026-12-10), read from staff/index.html: Salon Settings first (the salon's
 * profile, its Stripe and subscription side by side, Appearance, Sign out),
 * Team with My profile at the top and a ⋯ menu on each person, each
 * person's pay and fee in their own window, and Money as Payroll and Fees to
 * review side by side with Finance under them.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const html = readFileSync(new URL('../staff/index.html', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const body = (name) => {
  const at = html.search(new RegExp(`(?:async )?function ${name}\\(`));
  assert.ok(at >= 0, `${name} is in the page`);
  const rest = html.slice(at);
  return rest.slice(0, rest.search(/\n\}\n/) + 3);
};
const pane = (id) => {
  const at = html.indexOf(`id="set-${id}"`);
  assert.ok(at >= 0, `#set-${id} is in the page`);
  const next = html.indexOf('<div class="setpane', at + 10);
  return html.slice(at, next < 0 ? undefined : next);
};

test('the first tab is Salon Settings, and there is no separate Salon tab', () => {
  const seg = html.slice(html.indexOf('id="setSeg"'), html.indexOf('</div>', html.indexOf('id="setSeg"')));
  assert.match(seg, /data-set="me"[^>]*>Salon Settings</);
  assert.ok(!seg.includes('data-set="salon"'));
  assert.ok(!html.includes('id="set-salon"'));
  // An old link to the Salon tab lands on Salon Settings.
  assert.match(body('showSetting'), /if \(!SET_TABS\.includes\(name\)\) name = 'me';/);
});

test('Salon Settings: profile, then Stripe beside Subscription, then Appearance and Sign out', () => {
  const me = pane('me');
  const at = (s) => { const i = me.indexOf(s); assert.ok(i >= 0, `${s} is on Salon Settings`); return i; };
  assert.ok(at('id="business"') < at('id="salonDuo"'));
  const duo = me.slice(at('id="salonDuo"'), at('id="payCard"'));
  assert.ok(duo.indexOf('id="stripeCard"') < duo.indexOf('id="subCard"'), 'Stripe on the left, Subscription on the right');
  assert.ok(at('id="payCard"') < at('Appearance</h2>'));
  assert.ok(at('Appearance</h2>') < at('id="signOutBtn"'));
  assert.ok(!me.includes('id="myWorkCard"') && !me.includes('id="myEdit"'), 'your own profile is on Team now');
});

test('Team: My profile with your services and hours, then the team members', () => {
  const team = pane('team');
  assert.ok(team.indexOf('id="myEdit"') >= 0 && team.indexOf('id="myWorkCard"') >= 0);
  assert.ok(team.indexOf('id="myWorkCard"') < team.indexOf('id="team"'));
  assert.match(body('showSetting'), /name === 'team'\) \{ setMyWorkOpen\(false\); loadMyWork\(\); loadAccount\(\); loadMyHours\(\); loadTimeClock\(\); \}/);
  // You are not listed again among the members.
  assert.ok(!/memberRow\(current, true\)/.test(body('renderTeam')));
});

test('Money: Payroll beside Fees to review, Finance under them', () => {
  const money = pane('payment');
  const duo = money.slice(money.indexOf('id="moneyDuo"'), money.indexOf('id="homeFin"'));
  assert.ok(duo.indexOf('id="cashCard"') >= 0 && duo.indexOf('id="cashCard"') < duo.indexOf('id="feeCard"'));
  for (const gone of ['stripeCard', 'subCard', 'payCard']) assert.ok(!money.includes(`id="${gone}"`), `#${gone} is off Money`);
});

test('a person\'s window: email and role for the owner, the rest of who they are read only', () => {
  const open = body('openMember');
  assert.match(open, /if \(m && !self\) for \(const k of \['name', 'username', 'phone'\]\) f\.elements\[k\]\.disabled = true;/);
  assert.match(open, /\$\('memberPic'\)\.disabled = Boolean\(viewOnly \|\| noLogin \|\| \(m && !self\)\)/);
  // Only the person connects their own calendar.
  assert.match(body('paintTools'), /const canAct = Boolean\([^;]*&& self\);/);
  // Their services and hours open folded.
  assert.match(open, /setWorkFolds\(Boolean\(m && !self\)\)/);
});

test('each person\'s pay is set in their own window, by the server\'s say', () => {
  assert.ok(html.includes('id="memberPayWrap"'));
  assert.match(body('openMember'), /paintMemberPay\(m, self\)/);
  assert.match(body('memberPayRow'), /moneyCfg\.canEdit/);
  assert.match(html, /\$\('memberPay'\)\.addEventListener\('click', \(e\) => savePayRow\(e, memberPayRow\)\)/);
});

test('Other holds their own services and the no-show fee', () => {
  const g = body('otherGroup');
  assert.match(g, /<b>Other<\/b>/);
  assert.match(g, /id="svcOwn"/);
  assert.match(g, /appendChild\(fee\)/);
  // Brought home before the list is redrawn, so the box is never lost.
  assert.match(body('paintServices'), /\$\('memberNotesWrap'\)\.after\(\$\('memberFeeWrap'\)\)/);
});

test('the ⋯ menu sends a password reset or removes; the window no longer removes', () => {
  const menu = body('memberMenu');
  assert.match(menu, /Send password reset/);
  assert.match(menu, /Remove from team/);
  assert.match(body('sendMemberReset'), /action: 'request', email: m\.email/);
  assert.ok(!/delete: 'Remove from team'/.test(body('openMember')));
});
