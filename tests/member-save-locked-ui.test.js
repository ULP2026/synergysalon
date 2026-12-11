/**
 * Saving somebody else's team window (2026-12-11, RJ: "Type a name at the
 * top." on Dina's and Sydaria's windows). Since Luis's final review the
 * owner cannot change another person's name, username or phone, so those
 * inputs are disabled, and a browser leaves disabled inputs out of
 * FormData: the save read an empty name and refused. They are read from
 * the inputs themselves, which keep their value while disabled.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const html = readFileSync(new URL('../staff/index.html', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const start = html.indexOf("$('memberForm').onsubmit = async (e) => {");
const save = html.slice(start, html.indexOf('\n};\n', start));

test('the team window locks name, username and phone for somebody else', () => {
  assert.ok(start >= 0);
  assert.match(html, /if \(m && !self\) for \(const k of \['name', 'username', 'phone'\]\) f\.elements\[k\]\.disabled = true;/);
});

test('its Save reads those three from the inputs, not from FormData', () => {
  for (const k of ['name', 'username', 'phone']) {
    assert.ok(!save.includes(`f.get('${k}')`), `${k} is not read through FormData`);
    assert.ok(save.includes(`el.${k}.value`), `${k} is read from its input`);
  }
});
