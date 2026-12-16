/**
 * The services of one visit, the same everywhere (asked for 2026-10-31: a
 * booking of several services showed only its first on the ticket, in the
 * emails and in the client's activity).
 *
 * An appointment row has one service_id, the first of the visit. Every
 * service of it is itemized in appointments.services (migration 031,
 * written at booking from combineServices().lines). Before that column
 * exists, or for a visit booked before it, the website's own list in the
 * notes ("Services: ...", enquiry.js) is the next best record, and the
 * first service alone the last. Nothing is ever guessed.
 */

/**
 * The `updated_at` part of an UPDATE of appointments for a change that is
 * not when the visit was marked: its price, its note, the client's name.
 * It stays on a done visit and a No Show, because the client's Activity
 * dates both by it (2026-12-16); on any other it moves, so the Google copy
 * follows.
 */
export const CHANGED_AT = `updated_at = CASE WHEN status IN ('completed', 'no_show') THEN updated_at ELSE now() END`;

/**
 * SQL for the visit's name, its services joined with " + " in the order
 * they were booked. Through to_jsonb, so it runs on a database without the
 * column. `a` is the appointments alias, `v` the services alias.
 */
export function visitNameSql(a = 'a', v = 'v') {
  return `COALESCE(
    (SELECT string_agg(x.l ->> 'name', ' + ' ORDER BY x.o)
       FROM jsonb_array_elements(CASE WHEN jsonb_typeof(to_jsonb(${a}) -> 'services') = 'array'
                                      THEN to_jsonb(${a}) -> 'services' END) WITH ORDINALITY AS x(l, o)
      WHERE x.l ->> 'name' <> ''),
    replace(substring(${a}.notes from '(?n)^Services: (.+)$'), ', ', ' + '),
    ${v}.name)`;
}

/** SQL for the itemized lines, or NULL. */
export function visitLinesSql(a = 'a') {
  return `CASE WHEN jsonb_typeof(to_jsonb(${a}) -> 'services') = 'array' THEN to_jsonb(${a}) -> 'services' END`;
}

/**
 * The lines as the app shows them: name, price in cents (null when the
 * service has none) and minutes. From the itemized list when there is
 * one; otherwise one line per name in the visit's name, unpriced, since
 * how a total split between them was never recorded.
 */
export function visitLines(lines, name) {
  if (Array.isArray(lines) && lines.length) {
    return lines.map((l) => ({
      name: String(l?.name || ''),
      priceCents: Number.isFinite(l?.priceCents) ? l.priceCents : null,
      durationMin: Number.isFinite(l?.durationMin) ? l.durationMin : null,
    })).filter((l) => l.name);
  }
  return String(name || '').split(' + ').filter(Boolean)
    .map((n) => ({ name: n, priceCents: null, durationMin: null }));
}

/**
 * A client's service history, as Envision's History tab lays it out (RJ,
 * 2026-12-11): one row a service, newest first, with its stylist and price.
 * Only visits that have started and were kept (not cancelled, not a no-show).
 * An itemized visit gives a row per line at that line's price; one from
 * before itemizing is a single row at its total, never a guessed split.
 */
/**
 * Is this visit the client's first? True when they have no earlier visit,
 * with any stylist, that was not cancelled; false when they have one; null
 * for a visit with no client. One rule for Home's Coming up and New bookings,
 * Appt. Book's cards and the ticket ("New client" or "Returning").
 */
export function firstVisitSql(a = 'a') {
  return `(CASE WHEN ${a}.contact_id IS NULL THEN NULL ELSE NOT EXISTS (
    SELECT 1 FROM appointments p
     WHERE p.contact_id = ${a}.contact_id AND p.id <> ${a}.id
       AND p.status <> 'cancelled' AND p.starts_at < ${a}.starts_at) END)`;
}

export function serviceHistory(appts, now = new Date()) {
  const out = [];
  for (const a of appts || []) {
    const start = new Date(a.starts_at);
    if (!(start <= now) || a.status === 'cancelled' || a.status === 'no_show') continue;
    const base = { ref: a.ref, startsAt: start.toISOString(), stylist: a.stylist || '' };
    if (Array.isArray(a.lines) && a.lines.length) {
      for (const l of visitLines(a.lines, a.service)) out.push({ ...base, service: l.name, priceCents: l.priceCents });
    } else {
      out.push({ ...base, service: String(a.service || ''), priceCents: Number.isFinite(a.price_cents) ? a.price_cents : null });
    }
  }
  return out.sort((x, y) => y.startsAt.localeCompare(x.startsAt));
}
