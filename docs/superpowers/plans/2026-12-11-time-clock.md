# Time Clock Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** People marked "Uses the time clock" clock in and out from the top bar; the owner and admins see, fix and download the record. Record only, no payroll rules.

**Architecture:** Migration 075 (also in ensure-schema) adds `staff_users.time_clock`, `time_entries` and `time_entry_changes`. Pure helpers in `api/_lib/time-clock.js` (weeks, totals, CSV) and one staff route `api/staff/_routes/clock.js` behind the existing staff router. The switch saves through `/api/staff/team {action:'update', timeClock}`. The console gets a top-bar button, My hours in My profile and a Time clock card on Settings, Team.

**Tech Stack:** Node ESM, `pg`, luxon, node:test against the local Postgres (port 5544), the single-file console `staff/index.html`.

**Spec:** `docs/superpowers/specs/2026-12-11-time-clock-design.md`

## Global Constraints

- Migration number **075**; the same statements in `api/_lib/time-clock-schema.js`, spread into `ensure-schema.js` after `...STYLIST_NOSHOW_SCHEMA`. Additive, idempotent, safe on two cold starts.
- `time_entries.staff_user_id` has **no foreign key**; `staff_name` stored at clock-in.
- One open entry per person: partial unique index `(staff_user_id) WHERE ended_at IS NULL`.
- `CHECK (ended_at IS NULL OR ended_at > started_at)`.
- Clock in/out times are always `now()` on the server; the request never names its own time.
- Salon clock = `tenant.timezone`. Week shown Monday 00:00 to next Monday 00:00 local, reading only. An entry belongs to the local day it started.
- Totals: closed entries only, whole minutes (`floor(seconds/60)` per entry), summed.
- Fix / add: reason 1-300 chars required; end after start; no start or end in the future; no overlap with the same person's other entries (409 `OVERLAP`); a `time_entry_changes` row in the same transaction. No delete.
- Error codes: `CLOCK_OFF` (403), `ALREADY_IN` (409), `NOT_IN` (409), `OVERLAP` (409).
- The agency login (`isAgency`) never clocks, is never offered the switch, never listed in Add missed entry.
- Owner/admin = `canManageTeam(user)`.
- Cast every SQL parameter inside a function call (`$1::timestamptz`, `$2::uuid`).
- Every new console phrase in `I18N_ES`.
- No new file under `api/` outside `_lib` and `staff/_routes` (12-function limit).
- Tests on local Postgres only, tenant slug `zz-clock`, removed by the test.

## Review Focus

1. Two clock-in requests at the same moment (double tap, two devices): exactly one entry opens, the other gets 409 `ALREADY_IN`. Test in Task 2.
2. An entry crossing midnight or a DST change (Mar 8 2026 style): belongs to its start day, minutes are real elapsed minutes. Test in Task 1.
3. A removed person (login deleted): their entries still list under `staff_name` in the team view and CSV. Test in Task 2.
4. A stylist (not owner/admin) calling `?team=1`, PATCH, or `timeClock` on team update: 403. Test in Tasks 2 and 3.
5. CSV cells starting with `=`, `+`, `-`, `@` in a name or reason are quoted so Excel does not run them. Test in Task 1.

---

### Task 1: Schema 075 and the pure helpers

**Files:**
- Create: `api/_lib/time-clock-schema.js`, `db/migrations/075-time-clock.sql`, `api/_lib/time-clock.js`
- Modify: `api/_lib/ensure-schema.js` (import, spread after `...STYLIST_NOSHOW_SCHEMA`)
- Test: `tests/time-clock.test.js`

**Interfaces:**
- Produces: `TIME_CLOCK_SCHEMA: string[]`;
  `weekOf(dateIso: string|null, zone: string, now?: DateTime) -> { from: DateTime, to: DateTime, key: 'YYYY-MM-DD' }` (Monday start);
  `entryMinutes(startedAt: Date|string, endedAt: Date|string|null) -> number|null`;
  `summarize(entries: Array<{startedAt, endedAt}>, zone) -> { totalMin: number, days: { 'YYYY-MM-DD': number }, openCount: number }`;
  `localToInstant(date: 'YYYY-MM-DD', time: 'HH:MM', zone) -> Date` (throws HttpError 400 on bad input);
  `csvFor(people: Array<{name, entries:[{startedAt, endedAt, lastReason}]}>, zone) -> string`;
  `fmtMinutes(min) -> '32h 15m'`.

- [ ] **Step 1: Write the failing tests** in `tests/time-clock.test.js`:
  - `weekOf('2026-12-11', 'America/New_York')` → `key '2026-12-07'`, `from` Mon Dec 7 00:00 ET, `to` Mon Dec 14 00:00 ET; `weekOf(null, …, now=Sun Dec 13 23:30 ET)` → key `2026-12-07`.
  - `entryMinutes('2026-12-11T14:00:30Z','2026-12-11T22:15:10Z') === 494`; open → `null`.
  - Across DST: start `2026-03-07T22:00 ET` end `2026-03-08T06:00 ET` → `420` minutes, counted on day `2026-03-07`.
  - `summarize` skips open entries in `totalMin`, `openCount` 1.
  - `localToInstant('2026-12-11','09:05','America/New_York').toISOString() === '2026-12-11T14:05:00.000Z'`; `'25:00'` throws 400.
  - `csvFor`: header `Person,Date,In,Out,Minutes,Hours,Fixed`; an open entry row has Out `OPEN` and empty Minutes/Hours; a total row `Total,,,,<min>,<hours 2dp>,`; a name `=cmd` is written `"'=cmd"`.
  - `fmtMinutes(1935) === '32h 15m'`, `fmtMinutes(45) === '0h 45m'`.
  - `TIME_CLOCK_SCHEMA` is spread into ensure-schema's list (read the source: `...TIME_CLOCK_SCHEMA`).

- [ ] **Step 2: Run** `node --test tests/time-clock.test.js` — Expected: FAIL (module not found).

- [ ] **Step 3: Implement** the schema (statements: `ALTER TABLE staff_users ADD COLUMN IF NOT EXISTS time_clock boolean NOT NULL DEFAULT false`; `CREATE TABLE IF NOT EXISTS time_entries (...)` per spec with `source text NOT NULL DEFAULT 'clock' CHECK (source IN ('clock','owner'))`; `CREATE UNIQUE INDEX IF NOT EXISTS time_entries_one_open ON time_entries (staff_user_id) WHERE ended_at IS NULL`; `CREATE INDEX IF NOT EXISTS time_entries_week ON time_entries (tenant_id, started_at)`; `CREATE TABLE IF NOT EXISTS time_entry_changes (...)` with `reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 300)`), the same SQL in `075-time-clock.sql`, and the helpers with luxon. CSV quoting: wrap every cell in quotes when it holds `,` `"` or newline; prefix `'` when it starts with `= + - @`.

- [ ] **Step 4: Run** `node --test tests/time-clock.test.js` — Expected: PASS.

- [ ] **Step 5: Commit** `git add api/_lib/time-clock-schema.js api/_lib/time-clock.js api/_lib/ensure-schema.js db/migrations/075-time-clock.sql tests/time-clock.test.js && git commit -m "Time clock: migration 075 and week, total and CSV helpers"`

### Task 2: The clock route

**Files:**
- Create: `api/staff/_routes/clock.js`
- Modify: `api/staff/[action].js` (import, `clock` in `ROUTES`)
- Test: `tests/time-clock.integration.test.js`

**Interfaces:**
- Consumes: Task 1 helpers; `requireStaff`, `canManageTeam`, `isAgency`, `assertSameOrigin` (auth.js); `tenantForUser`; `query`, `transaction`, `UNIQUE_VIOLATION` (db.js); `ensureSchema`.
- Produces (HTTP, `/api/staff/clock`):
  - `GET ?week=` → `{ enabled, open: {id, startedAt}|null, week: {key, from, to, entries:[{id, startedAt, endedAt, minutes, day, source, fixed}], totalMin} }`
  - `GET ?team=1&week=` (admin) → `{ week:{key,from,to}, people:[{staffUserId, name, onTeam, timeClock, entries:[{id,startedAt,endedAt,minutes,day,source,history:[{at,by,oldStart,oldEnd,newStart,newEnd,reason}]}], days:{}, totalMin, openCount}], team:[{id,name}] }` (`team` = current non-agency active logins, for Add missed entry)
  - `GET ?team=1&week=&csv=1` (admin) → `text/csv; charset=utf-8`, `Content-Disposition: attachment; filename="time-clock-<key>.csv"`, BOM first.
  - `POST {action:'in'|'out'}` → `{ ok, open }`
  - `PATCH {id, date, start, end, reason}` or `{staffUserId, date, start, end, endDate?, reason}` → `{ ok, entry }`. `start`/`end` are `HH:MM` on `date` (an `end` earlier than `start` means the next day; `end` may be `null` only when fixing an open entry's start).

- [ ] **Step 1: Write the failing tests** (pattern of `tests/stylist-noshow.integration.test.js`: own `call()`, `sessionFor`, `cleanup`, tenant `zz-clock`):
  - clock off → POST in is 403 `CLOCK_OFF`; GET says `enabled:false`.
  - on → POST in 200, second POST in 409 `ALREADY_IN`; `Promise.all` of two POST in after an out → exactly one 200 and one 409.
  - POST out closes; POST out again 409 `NOT_IN`; clock switched off while open → POST out still 200.
  - GET own week lists the entry; totals skip an open entry.
  - stylist GET `?team=1` → 403; PATCH by stylist → 403.
  - owner PATCH fix with reason → entry changed, one `time_entry_changes` row with old and new times; no reason → 400; end before start handled as next day only via `endDate`, plain end ≤ start same day → 400; future end → 400; overlapping another entry → 409 `OVERLAP`.
  - owner add missed entry → `source 'owner'`, change row with `old_*` null.
  - deleting the person's `staff_users` row: their entries still in `?team=1` with `onTeam:false` and the stored name; not in `team`.
  - CSV: status 200, content type csv, starts with BOM, has the person's name row and a `Total` row.

- [ ] **Step 2: Run** `node --test --test-concurrency=1 tests/time-clock.integration.test.js` with the local env — Expected: FAIL (route missing).

- [ ] **Step 3: Implement** `clock.js` with `handler({GET, POST, PATCH})`; `ensureSchema()` first in each method. `in`: read `time_clock` via `to_jsonb(u)->>'time_clock'`, refuse agency; insert, catch `UNIQUE_VIOLATION` → 409 `ALREADY_IN` with the open entry. `out`: `UPDATE ... SET ended_at = now() WHERE staff_user_id=$1 AND ended_at IS NULL RETURNING`; none → `NOT_IN`. PATCH inside `transaction`: `SELECT ... FOR UPDATE` the entry (tenant-scoped), overlap check `tstzrange(started_at, COALESCE(ended_at, 'infinity')) && tstzrange($a::timestamptz, $b::timestamptz)` excluding the entry itself, then update/insert and the change row with `changed_by_name = user.name`. Wire into the router.

- [ ] **Step 4: Run** the test — Expected: PASS.

- [ ] **Step 5: Commit** `git add api/staff/_routes/clock.js "api/staff/[action].js" tests/time-clock.integration.test.js && git commit -m "Time clock: /api/staff/clock (in, out, own week, team week, fix, add, CSV)"`

### Task 3: The "Uses the time clock" switch on the server

**Files:**
- Modify: `api/staff/_routes/team.js` (GET row: `(to_jsonb(u) ->> 'time_clock')::boolean AS time_clock` and `timeClock: r.time_clock === true` on each member; update action: `body.timeClock`)
- Test: add to `tests/time-clock.integration.test.js`

**Interfaces:**
- Produces: `POST /api/staff/team {id, action:'update', timeClock: boolean}`; `members[].timeClock`.

- [ ] **Step 1: Write the failing tests:** owner sets `timeClock:true` → 200 and column true; a stylist sending it for themselves → 403; non-boolean → 400; owner setting it on the agency login → 400 "The agency's login does not use the time clock."; GET team shows `timeClock`.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement** beside the `alsoStylist` block (same checks, `add('time_clock', body.timeClock)`; agency check with `isAgency(target)`).
- [ ] **Step 4: Run** the integration file — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -am "Time clock: Uses the time clock switch on the team update"`

### Task 4: The console

**Files:**
- Modify: `staff/index.html`
- Test: `tests/time-clock-ui.test.js` (reads the source, like `tests/noshow-fee-policy-ui.test.js`), then a headless check against the local console.

**Interfaces:**
- Consumes: Task 2 HTTP API, Task 3 switch.
- Produces (DOM ids): `#clockBtn` (in `.grn-cell` before `#karenBtn`), `#clockDlg` (clock-out confirm), `#myHoursCard` (Team tab, after `#myWorkCard`), `#tcCard` (Team tab, after Team Members, owner/admin only), `#tcFixDlg`, `#memberClockWrap` with `#memberClock` switch (in the member window after `#memberRoleNote`).

- [ ] **Step 1: Write the failing UI test** asserting: the five ids exist; `paintClock` never sends a time on in/out (the POST bodies are exactly `{action:'in'}` / `{action:'out'}`); the clock-out path opens `#clockDlg` before posting; `#tcCard` is hidden unless `me.user.canManageTeam`; the switch posts `timeClock` through `/api/staff/team`; `I18N_ES` has `'Clock in'`, `'Clock out'`, `'Time clock'`, `'My hours'`, `'Uses the time clock'`, `'Add missed entry'`, `'Download week (CSV)'`, `'Still clocked in'`; the agency (`me.user.agency`) never shows the switch.
- [ ] **Step 2: Run** `node --test tests/time-clock-ui.test.js` — Expected: FAIL.
- [ ] **Step 3: Implement:**
  - `loadClock()` after `/me` loads: `GET /api/staff/clock`; `#clockBtn` hidden unless `enabled` or `open`. `paintClock()`: grey "Clock in"; open → green "On the clock · H:MM" from `startedAt`, refreshed every 30 s; open since an earlier local day → amber "On the clock since Tue 9:02 AM". Click while out → POST in; while in → `#clockDlg` "Clock out at 5:02 PM?" then POST out. Toast on each. Under 720px fixed bottom-left, mirroring Call Karen.
  - `#myHoursCard` (only when the GET had `enabled` or any entries): week arrows, rows day · in · out · length, total; read-only.
  - `#tcCard`: week arrows (Monday–Sunday, "for reading"), one row per person with total and "Still clocked in" amber marker, opening to entries with **Fix** (`#tcFixDlg`: date, in, out, reason, history list) and **Add missed entry** (person picker from `team`), a warning line when `openCount`, and **Download week (CSV)** as a link to `?team=1&week=&csv=1`.
  - Member window switch: shown for owner/admin viewers on any login except the agency's, saved at once like `#memberAlso`.
  - `I18N_ES` entries for every new phrase.
- [ ] **Step 4: Run** the UI test — Expected: PASS. Then headless check (puppeteer-core, local console on the test DB, ZZ owner and ZZ front-desk login): switch on, Clock in shows the green button, clock out through the confirm, owner card shows the entry, Fix saves with a reason, CSV downloads; screenshot at 1440 and 390px; no console errors.
- [ ] **Step 5: Commit** `git add staff/index.html tests/time-clock-ui.test.js && git commit -m "Time clock: top-bar button, My hours, Time clock card, Uses the time clock switch"`

### Task 5: Docs, full suite

**Files:**
- Modify: `CLAUDE.md` (a **Time clock** bullet under Staff console, after "Also works as a stylist"), `api/_lib/karen-knowledge.js` (the Team line: the clock, who sees it, Fix needs a reason, no pay amounts).

- [ ] **Step 1:** Write both, in the repo's voice (what, why, where; migration 075; "record only, no payroll rules, RJ 2026-12-11").
- [ ] **Step 2: Run** the full serial suite against the local Postgres. Expected: all pass except the known Windows line-ending test.
- [ ] **Step 3: Commit** `git commit -am "CLAUDE.md and Karen's guide: the time clock"`
