# Time clock: clock in and clock out, for hourly pay

Date: 2026-12-11. Asked for by RJ ("a timer like ClickUp, for each user",
then: to pay someone by the hour; "we need to record clock in clock out";
option 1 chosen; and on the forgotten clock-out and pay-week questions:
"We need just to record").

**Scope in one line:** the app records clock-ins and clock-outs exactly as
they happen. It applies no payroll rules: no shift limits, no automatic
flags or closing, no pay week. Whoever runs payroll reads the record.

## Intent

Some people at a salon are paid by the hour (front desk, an assistant). The
salon needs an exact, checkable record of when each of them started and
stopped work, so the person who runs payroll can pay them. The app records
the hours; **the money is worked out and paid outside the app**.

Success: an hourly person taps Clock in when they arrive and Clock out when
they leave, every day, without thinking about it; at the end of the week the
owner opens one card, sees each person's hours, fixes the odd forgotten
clock-out with a reason, and downloads the entries for payroll.

## Goals

- One tap to clock in, one to clock out, from any page, on a computer or a
  phone, with the running time on show while clocked in.
- The time recorded is the server's, on the salon's clock (America/New_York
  for Synergy, `tenant.timezone`), to the minute. Never rounded to quarters.
- Only people the owner marks **"Uses the time clock"** see the clock.
- The owner (and admins: `canManageTeam`) sees everyone's entries by week,
  with daily and weekly totals; can fix an entry or add a missed one, always
  with a reason, and every fix is kept (who, when, before, after, why).
- Each clocking person sees their own entries and this week's total.
- The entries shown can be downloaded as a CSV for payroll.

## Non-goals (this round)

- Pay rates, amounts owed, overtime, taxes, or anything in Cash Out or
  Payroll. Rates are Luis's to set; paying wages through the app is a money
  rule he has not made. Nothing here touches Stripe or `visit-money.js`.
- Clocking in by text to Karen (a later addition on top of this).
- Location checks: anyone may clock in from anywhere; the owner sees every
  entry instead.
- Separate break types. A break is a clock-out and a clock-in.
- Comparing clocked hours with Available Hours or Appt. Book.
- Automatic clock-out, shift-length limits, or any rule that marks or
  holds back an entry ("we need just to record").
- A pay week or pay period. The card shows a calendar week for reading; it
  decides nothing about pay.

## Anti-goals (failure even if it "works")

- An hour changed with no trace of who changed it and why.
- A time taken from the browser: a phone with the wrong clock, or a request
  that names its own time, must not decide when someone clocked in.
- Two open entries for one person (double pay), from a double tap or two
  devices.
- A forgotten clock-out going unseen: it is recorded as it is, but shown
  in amber until the owner fixes it (a display, not a rule).
- Someone's hours vanishing when they are removed from the team.

## Constraints

- Vercel Hobby: 12 functions. The API is a new route under
  `api/staff/_routes/` behind the staff router, never a new file under `api/`.
- Migration **075** (074 is the live per-stylist no-show; 073 belongs to the
  unmerged owner-stylist-view branch), also in `ensure-schema.js` (additive,
  guarded, safe on two cold starts).
- Reads of the new `staff_users` column go through `to_jsonb` so the
  console loads before 075 runs (the repo's rule).
- Cast every SQL parameter used inside a function call (`$1::timestamptz`).
- The console's Spanish layer: every new phrase goes into `I18N_ES`.
- `[hidden]` loses to author `display` rules; the console has
  `[hidden]{display:none !important}`, rely on it.
- The agency login (`isAgency`) never clocks and is never listed.
- Tests run only against the local Postgres; ZZ test data, removed after.

## Approaches considered

1. **A clock in the top bar, the owner's Time clock card in Settings, Team
   (chosen by RJ).** Always one tap away, which is what keeps hourly records
   honest (a forgotten clock-out is the main way they go wrong). Costs one
   more control in the top bar.
2. A Home card only. Simpler, but out of sight on every other page, so
   clock-outs get forgotten.
3. Clock in by texting Karen. Good on a phone, but depends on Karen's
   number and a text can be delayed; better later, on top of 1.

## The design (as decided)

### Data (075)

- `staff_users.time_clock boolean NOT NULL DEFAULT false`: "Uses the time
  clock". Set by the owner or an admin in the person's window.
- `time_entries`:
  `id uuid PK`, `tenant_id uuid NOT NULL`, `staff_user_id uuid NOT NULL`
  (no foreign key, on purpose: removing someone deletes their login, and
  their hours must stay for payroll), `staff_name text NOT NULL` (the name
  at clock-in, so a removed person still reads right), `started_at
  timestamptz NOT NULL`, `ended_at timestamptz NULL`, `created_at`,
  `updated_at`, `source text NOT NULL` ('clock' or 'owner': an entry the
  owner added by hand), `CHECK (ended_at IS NULL OR ended_at > started_at)`.
  A partial unique index on `(staff_user_id) WHERE ended_at IS NULL`: one
  open entry per person, enforced by the database (a double tap or two
  devices cannot open two).
- `time_entry_changes`: `id`, `tenant_id`, `entry_id`, `changed_by uuid`,
  `changed_by_name text`, `at timestamptz DEFAULT now()`, `old_start`,
  `old_end`, `new_start`, `new_end`, `reason text NOT NULL` (1 to 300
  characters). One row for every fix and every hand-added entry
  (old_* null). Never updated or deleted by the app.

### API: `/api/staff/clock` (`_routes/clock.js`)

- `GET` (any signed-in staff): `{ enabled, open: {id, startedAt} | null,
  week: {from, to, entries: [...], totalMin} }` for the person themselves,
  week of `?week=YYYY-MM-DD` (default this week).
- `GET ?team=1&week=` (`canManageTeam` only, 403 otherwise): every person
  with entries that week or `time_clock` on, each with their entries, a
  total per day and for the week, open entries flagged, and each entry's
  fix history.
- `GET ?team=1&week=&csv=1`: the same as a CSV download (one row per
  entry: person, date, in, out, minutes, hours to two decimals, "fixed"
  with the last reason, and a total row per person).
- `POST {action:'in'}`: needs `time_clock` on (403 `CLOCK_OFF`); inserts
  `started_at = now()`. Already clocked in: 409 `ALREADY_IN` with the open
  entry (the unique index is the last word in a race).
- `POST {action:'out'}`: closes the person's open entry at `now()`. Not
  clocked in: 409 `NOT_IN`. A clock-out is allowed even if the owner has
  switched their clock off since (so nobody is left open).
- `PATCH {id, start, end, reason}` (`canManageTeam`): fixes an entry,
  their own included; `end` may close an open one. `PATCH {staffUserId,
  start, end, reason}` adds a missed entry (`source 'owner'`). Times are
  given as the salon's local date and time and turned into instants on the
  salon's clock; refused if end is not after start, if it would overlap
  another entry of that person (409 `OVERLAP`), if an end is in the future,
  or without a reason. Each writes a `time_entry_changes` row in the same
  transaction.
- No delete in this round (an entry made by mistake is fixed to its real
  times, or a 1-minute entry with a reason; deleting hours is a later
  decision).
- The client never sends a time for its own clock in or out.

### Who sees what

- The clock button: only for a login with `time_clock` on (never the
  agency). Commission stylists and booth renters do not see it unless
  marked.
- A person sees only their own entries. The owner and admins see all.
- "Uses the time clock" switch: in the person's window, owner and admins
  only, saved at once through `/api/staff/team {action:'update', timeClock}`
  (the same way "Also works as a stylist" saves).

### Console

- **Top bar** (`#clockBtn`, beside Ask Karen): "Clock in" (grey); clocked
  in it is green and reads "On the clock · 2:14", ticking every 30 seconds
  from the server's `startedAt`. Pressing it while in opens a small confirm
  ("Clock out at 5:02 PM?") so a stray tap does not end a shift; clocking
  in needs no confirm. On phones (720px and narrower) it floats bottom-left,
  mirroring Call Karen bottom-right. A clock-in still open from a previous
  day reads "On the clock since Tue 9:02 AM" in amber, so a forgotten
  clock-out is seen the next morning.
- **My hours** (the person's own): in My profile on the Team tab, this
  week's entries (day, in, out, length) and the total, with the week's
  arrows. Read-only.
- **Time clock card** (owner and admins), in Settings, Team under Team
  Members: a calendar week (Monday to Sunday, for reading only) with arrows, one row per person with
  the week's total ("32h 15m"), opening to their days and entries. An open
  entry from an earlier day is marked "Still clocked in" in amber. Each
  entry has **Fix** (a small window: date, in, out, reason; shows the
  entry's history), each person has **Add missed entry**, and the card has
  **Download week (CSV)**.

### Reporting rules

- An entry belongs to the day (salon's clock) it started on, even across
  midnight.
- Totals count closed entries only; an open entry shows its running time
  separately and is not in the total until closed or fixed.
- Minutes are exact (seconds dropped). The CSV gives minutes and hours to
  two decimals.

## Calls made after the builder check (mine, for RJ to correct)

- **Who can be marked:** any login except the agency's, owners and admins
  included; an owner who clocks can fix their own entries, and the fix is
  logged like any other.
- **Clock switched off:** the person's existing entries stay; My hours
  still shows a week they have entries in; the button goes (a clock-out of
  an open entry is still allowed, as above).
- **Removed from the team:** their entries stay, listed under their stored
  name and id (the team view groups by `staff_user_id` with `staff_name`,
  never by joining `staff_users`); the owner can fix those entries, but Add
  missed entry offers only current team members.
- **Owner fixes:** a start in the future is refused as well as an end; no
  limit on how far back.
- **Totals:** summed from exact minutes per entry, then shown and exported
  once per person per week (no per-entry rounding to add up).
- **Open entries in the CSV:** included, marked OPEN with no hours, and the
  card warns above Download that the week has open entries.
- **Long entries:** recorded and counted as they are, whatever their
  length (RJ: "just record"). The only signal is the amber "Still clocked
  in" on an entry left open from an earlier day; the owner fixes it if it
  was a forgotten clock-out.
- **Week shown:** Monday to Sunday on the salon's clock, as a reading view
  only; the CSV lists each entry with its date, so payroll can cut it any
  way it likes.

## Left to the builder

- Exact styling, within the console's existing look (periwinkle, the nav's
  glass pills, the Settings cards).
- The precise wording of empty states and errors, in the app's voice.
- How the confirm on clock-out is drawn (the app's own small dialog).
- Test layout, following the repo's integration tests (real handlers,
  local Postgres, ZZ data).
- Update `CLAUDE.md` (a Time clock bullet) and Karen's guide
  (`karen-knowledge.js`) so she can explain it.
