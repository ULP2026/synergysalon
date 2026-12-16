/**
 * Saving a note whole when more than one person can have it open: a visit's
 * note, a client's notes and their formula (2026-12-15). The window sends
 * what it opened with (`was`); if somebody has saved since, theirs is kept
 * and sent back as `now`, never quietly replaced.
 */
import { HttpError } from './http.js';

/** One way of writing it: a textarea says \n where an import may have \r\n. */
export const plainText = (v) => String(v ?? '').replace(/\r\n?/g, '\n').trim();

/** The text typed, or a 400. Empty is allowed: that clears it. */
export function readText(v, what, max) {
  if (typeof v !== 'string') throw new HttpError(400, `${what} is missing.`);
  const text = plainText(v);
  if (text.length > max) throw new HttpError(400, `${what} can be up to ${max.toLocaleString('en-US')} characters.`);
  return text;
}

export function assertNotChanged(stored, was, what) {
  if (typeof was !== 'string') throw new HttpError(400, 'Open it again before saving.');
  const now = plainText(stored);
  if (plainText(was) === now) return;
  const err = new HttpError(409, `Somebody changed ${what} while you had it open.`, 'TEXT_CHANGED');
  err.extra = { now };
  throw err;
}
