/**
 * RJ, 2026-12-09: Ask Karen takes voice. A microphone beside her message box
 * turns what is said into the message, which then goes exactly as if typed.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const html = readFileSync(new URL('../staff/index.html', import.meta.url), 'utf8');
const body = (name) => {
  const at = html.search(new RegExp(`(?:async )?function ${name}\\(`));
  assert.ok(at >= 0, `${name} is in the page`);
  const rest = html.slice(at);
  return rest.slice(0, rest.search(/\r?\n\}\r?\n/) + 3);
};

// A stand-in for the browser's speech recognition: the test says words
// through it and ends it, as a person talking and pausing would.
class FakeRec {
  constructor() { FakeRec.last = this; this.started = false; this.aborted = false; }
  start() { this.started = true; }
  stop() { this.onend?.(); }
  abort() { this.aborted = true; this.onend?.(); }
  hear(parts) { this.onresult?.({ results: parts.map(([t, isFinal]) => Object.assign([{ transcript: t }], { isFinal })) }); }
}
const kListen = new Function(`${body('kListen')}; return kListen;`)();
const run = () => {
  const seen = { shown: [], sent: [], failed: [], ended: 0 };
  const h = kListen(FakeRec, 'en-US', {
    show: (t) => seen.shown.push(t), send: (t) => seen.sent.push(t),
    fail: (w) => seen.failed.push(w), end: () => { seen.ended += 1; },
  });
  return { h, rec: FakeRec.last, seen };
};

test('voice: what is said fills the box as it is heard, and is sent once when they stop', () => {
  const { rec, seen } = run();
  assert.equal(rec.started, true);
  assert.equal(rec.lang, 'en-US');
  assert.equal(rec.interimResults, true);
  rec.hear([['book a mens', false]]);
  rec.hear([['book a mens cut for Friday', true]]);
  assert.deepEqual(seen.shown, ['book a mens', 'book a mens cut for Friday']);
  assert.deepEqual(seen.sent, []);
  rec.onend();
  assert.deepEqual(seen.sent, ['book a mens cut for Friday']);
  assert.equal(seen.ended, 1);
});

test('voice: silence sends nothing, and closing Karen mid-sentence sends nothing', () => {
  const quiet = run();
  quiet.rec.onerror?.({ error: 'no-speech' });
  quiet.rec.onend();
  assert.deepEqual(quiet.seen.sent, []);
  assert.deepEqual(quiet.seen.failed, []);

  const cut = run();
  cut.rec.hear([['cancel my', false]]);
  cut.h.cancel();
  assert.equal(cut.rec.aborted, true);
  assert.deepEqual(cut.seen.sent, []);
});

test('voice: a refused microphone is said in plain words', () => {
  const { rec, seen } = run();
  rec.onerror({ error: 'not-allowed' });
  rec.onend();
  assert.equal(seen.failed.length, 1);
  assert.match(seen.failed[0], /microphone/i);
  assert.deepEqual(seen.sent, []);
});

test('voice: the button is in Karen\'s box, hidden unless the browser can listen, in the page\'s language', () => {
  const form = html.slice(html.indexOf('<form class="kd-input" id="karenForm"'), html.indexOf('</form>', html.indexOf('id="karenForm"')));
  assert.match(form, /<button type="button" class="kd-mic" id="karenMic"[^>]*hidden/);
  assert.match(html, /window\.SpeechRecognition \|\| window\.webkitSpeechRecognition/);
  assert.match(html, /kListen\(KAREN_REC, LOCALE,/);
  // Sent through the form, so voice takes the same road as typing.
  assert.match(body('kVoiceSend'), /requestSubmit\(\)/);
  // Spanish words for what the button and the box say while listening.
  for (const w of ['Talk to Karen', 'Stop listening', 'Listening…']) assert.ok(html.includes(`'${w}': '`), `${w} is in I18N_ES`);
});
