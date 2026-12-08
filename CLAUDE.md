# Synergy Salon: working notes

Read `README.md` first: it is the PMC, the client's brand and business record,
and it governs what may be said on the site. This file is the short version,
loaded on every message, so keep it short.

**The full notes are in `docs/app-notes.md`** (every feature, screen and
decision, with the date and the reason). Before changing a feature, grep that
file for it (`grep -n "Appt. Book" docs/app-notes.md`) and read its section:
much here looks wrong until you know why it was asked for. When you change a
feature, update its section there. Add something here only if every session
needs it.

## What this repo is

```
synergysalon.com          the public site (static HTML, design-tool bundles)
app.synergysalon.com      the staff console (staff/index.html, same project, host routing)
join.synergysalon.com     Rent a Chair landing (separate Vercel project, root: join/)
```

One repo, two Vercel projects. `vercel.json` does host-based routing.
`.vercelignore` must not exist: it applies to every project built from the
repo and once emptied the join deployment. On app.synergysalon.com the console
has no `/staff` in its addresses (`BASE`, `HOME_PATH`).

## Hard rules

- **Never invent a price.** AI scalp analysis at $40 is the one cleared figure.
  Clients never see prices in emails or the manage page (`CLIENT_PRICES`).
- **A former stylist is named nowhere in this repo.** `tests/former-stylist.test.js`
  checks every tracked file. Never write her name, not even as a hash.
- **Test data is named `ZZ ...`** and always removed afterwards.
- **Tests never run against the live database.** Set
  `TEST_DATABASE_URL` to a local Postgres; `tests/guard.js` refuses the live
  one. On Windows run the suite one file at a time
  (`--test-concurrency=1`): parallel files can deadlock on ensure-schema's
  `ALTER TABLE` locks.
- **Live database checks are read-only and inside `BEGIN READ ONLY` ...
  `ROLLBACK`.** Never a session `SET`: `DATABASE_URL` is the transaction
  pooler, and a session setting sticks to a shared backend.
- **Preview deployments share the live `DATABASE_URL`.** Anything done on a
  preview is real, and opening one runs ensure-schema against live. Don't open
  them for untested branches.
- **Secrets never go in chat, commits, ClickUp or screenshots.** `.env` is
  gitignored and must stay that way: anything committed here is served.
- **Comments explain why, not what.** Say the reason for the decision.
- **Verify against production** rather than asserting. Most bugs here passed a
  local check first.
- **Pushes to main** need Boss's first pass, Chief's inspection and GO, then
  RJ's explicit "push". Branches may be pushed on their own.

## The public pages are design-tool exports

`index.html`, the four service pages, Riverview and its copies (Brandon,
FishHawk, AI Scalp Analysis) are single-file bundles: a base64 manifest, the
whole page as one JSON string in `__bundler/template`, and a loader that calls
`documentElement.replaceWith()`.

- **A script inside the template never runs.** Anything that must run goes in
  the *static* `<head>`, binds to `document` or `window`, and delegates its
  handlers. A static `<style>` is thrown away too: re-insert it from script.
- **Every new export drops what is not in the design source** (GA4,
  canonical, Open Graph, link fixes, the booking adapter's hooks, prices,
  menu links) **and restores what was deleted from it**. After any export,
  re-apply and check: `grep -c leadconnectorhq *.html` is 0,
  `grep -c youtube index.html` is 0, `grep -l "2b1e0a12\|82e0ffb4" *.html`
  finds nothing, and `node --test tests/former-stylist.test.js
  tests/starting-price-ui.test.js` passes. `docs/app-notes.md` lists every
  re-apply item by page.
- Brandon, FishHawk and the scalp page are copies of Riverview with no design
  source of their own; the internal key stays `riverview` on purpose.
- Use string operations (`indexOf`, `slice`) on the template, never a regex
  (see Gotchas).

## Booking, in one screen

- **Postgres owns the diary.** Nothing is written to CENTRO (GoHighLevel) any
  more; `api/_lib/ghl.js` only reads, and `tests/ghl.test.js` fails if a write
  comes back.
- **Double-booking is prevented by the database:** the
  `appointments_no_overlap_blocks` exclusion constraint (processing breaks cut
  out by `appointment_blocks()`). Checking first in code cannot replace it.
- **Availability** is `availableSlots` in `api/_lib/availability.js`, from
  `stylist_hours`, `time_off` and `appointments`. Every path that books or
  moves a visit (online, desk, Karen, the guest's manage page) goes through it.
  Online only offers stylists with Google connected (or in
  `GOOGLE_OPTIONAL_STYLISTS`), and fails closed if Google can't be read.
- **Length and price** come from the stylist's own figures (`timing.js`:
  `timedService`, `ownTiming`, `ownPrice`), else the services table.
- **The website survey** has no backend of its own: the adapter in each page's
  static head posts to `/api/enquiry`. Identity comes from the survey's session
  id, not the email box; only the same session (`session_at` under a day)
  changes a contact or moves its booking.
- **Who sees what:** `api/_lib/scope.js` is the one rule (`seesAll`,
  `chairOf`, `clientInChairSql`). The owner (`canManageTeam`) sees the whole
  salon; everyone else their own chair. Every endpoint that returns
  appointments, clients or team details asks it on the server.

## Money switches (all off until Chief's GO)

- Card on file and no-show fees: `cardFeesOn()` in `stripe.js`, needing
  `STRIPE_SECRET_KEY` + `STRIPE_CARD_FEES=on`, and for a live key
  `STRIPE_CARD_FEES_LIVE=on`. Never `stripeReady()`.
- Ticket checkout: `TICKET_CHECKOUT=on` (`ticketCheckoutOn()`).
- Payroll Cash Out: `payoutsOn()` needs `STRIPE_PAYOUTS=on`; only card tickets
  from `PAYOUTS_FROM` (a timestamp with offset) count, unset pays $0, and the
  first cash out is capped at $1.
- Money is whole cents. A payment is written as `charging`/`processing` before
  Stripe is called and is looked up, never re-sent, when the answer is lost.

## Texting and Karen

- Texts go only to a client whose consent is on record
  (`contacts.sms_consent_at`). Never use `sms_ok` for consent: it defaults to
  true. Nothing marketing is texted (A2P campaign: customer care and
  appointment notifications only). `/sms-opt-in`'s consent box stays optional
  and unticked.
- Karen (by text, email and in the app) **only proposes**; a change runs only
  on the person's plain YES, through the app's own functions, which check
  again. `karen-desk.js` holds no SQL that writes (its test greps it). Times
  come only from `availableSlots`; no prices reach the model.
- `api/_lib/karen-knowledge.js` (`APP_GUIDE`) is how Karen knows the app:
  **change it when a screen changes.**

## Console conventions

- Spanish is a layer: add new phrases to `I18N_ES` by their exact English text.
- `[hidden]` is forced with `!important`; a second `let` of an existing name
  stops the whole console loading (`tests/ticket-pay-ui.test.js` parses it).
- New columns go in a numbered migration in `db/migrations/` **and** in
  `api/_lib/ensure-schema.js`; reads use `to_jsonb(x) ->> 'col'` so the app
  loads before a migration runs.

## Gotchas worth knowing before you hit them

**Untyped query parameters.** `tstzrange($1, $1 + make_interval(mins => $2))`
fails with `42P08` or `42883`. Cast every parameter inside a function call:
`$1::timestamptz`, `$2::int`.

**Vercel Hobby allows 12 serverless functions.** One file under `api/` is one
function. Staff endpoints live in `api/staff/_routes/` behind
`api/staff/[action].js`; `_`-prefixed paths are not functions. Too many and the
build succeeds but the deploy is refused.

**Hobby crons run once a day.** Do prompt work inline; the cron is a safety net.

**Supabase keeps extensions in an `extensions` schema.** `schema.sql` sets
`search_path` so the gist operator class is found; without it the exclusion
constraint silently fails to create.

**Use the transaction pooler** (port 6543). The direct connection is IPv6 only
and Vercel cannot reach it.

**`/` inside a RegExp literal is a `/`.** Exports escape `</` as
`</`, so a regex for it never matches. Use string operations on the
template.

**`[hidden]` loses to any author rule that sets `display`.** Hence the
`!important` rule in `staff/index.html`.

**Gmail throws away most of an email.** Inline every style, no `data:` images,
declare the charset in the document.

**A push to `main` has twice produced no deployment at all.** Confirm what is
live by fetching the page and checking something you changed; recover by
creating the production deployment from the sha.

## Local setup

```bash
npm install
cp .env.example .env        # then fill it in; never commit it
npm run db:setup            # schema + seed
npm run db:migrate          # anything newer
npm run staff:create        # a login for yourself
TEST_DATABASE_URL=postgres://... npm test   # local Postgres only
```

Secrets are shared out of band, not through the repo.
