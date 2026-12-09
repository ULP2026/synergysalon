// A window that has only a max-height (no height of its own) is as tall as
// its content. If the part inside it grows from a zero basis (flex: 1), some
// Safari versions size the window from that zero and it collapses to a thin
// line: the ticket did on an iPhone (2026-11-13), and New appointment did on
// a Mac (Sydaria, 2026-12-09, a 600px white line over the blurred book).
// Each such part must be sized from its content and allowed to shrink.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../staff/index.html', import.meta.url), 'utf8');

/** The declarations of the first rule whose selector is exactly `sel`. */
function rule(sel) {
  const at = html.indexOf(`  ${sel} {`);
  assert.ok(at >= 0, `no rule for ${sel}`);
  return html.slice(html.indexOf('{', at) + 1, html.indexOf('}', at));
}

const zeroBasis = (decl) => /(^|;)\s*flex:\s*1\s*(;|$)/.test(decl) || /flex:\s*\d+\s+\d+\s+0(%|px)?\s*(;|$)/.test(decl);

for (const sel of ['.bw form', '.bw-body', '.tkt-body', '.pay-in']) {
  test(`${sel} is sized from its content, never a zero basis`, () => {
    const decl = rule(sel);
    assert.ok(!zeroBasis(decl), `${sel} has a zero flex basis: ${decl.trim()}`);
    assert.match(decl, /flex:\s*1 1 auto/);
  });
}
