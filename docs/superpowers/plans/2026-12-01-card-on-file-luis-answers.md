# Card on file: Luis's answers (per-stylist fee, no-show alert, stylist approves) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the no-show fee each stylist's own, warn the desk 20 minutes after a visit's start that nobody has checked in, and let only the stylist whose client it is approve or waive the fee.

**Architecture:** The fee is typed by the stylist beside their prices (the settings object `services.noShowFee`, dollars, cleaned by `servicesFrom`), copied onto their chair as `stylists.noshow_fee_cents` by `syncStylist`, and read into every tenant load as `noshow_fees` (`{slug: cents}`), so the existing synchronous `policyFor(tenant, slug)` returns that stylist's fee in place of the salon's and every booking path (online, desk, Karen, manage page) picks it up unchanged. The alert is drawn by the console from what Appt. Book already loads plus one number from `diary.js`. Approval moves from `canReviewFees(user)` (role) to "the fee's visit is in the user's own chair".

**Tech Stack:** Node (Vercel functions), Postgres, plain-JS console (`staff/index.html`), website bundles' static heads, `node --test`.

**Spec:** Luis's answers in the Boss channel, messages 80140071489126 and 80140071489997 (2026-12-01), logged on ClickUp card 1k58pwrdap0 (comments 1800200000064999, 1800200000065005), and Boss's build scope (message 80140071489609).

## Global Constraints

- Local only on branch `card-on-file`. No push of any kind, no Stripe keys, no live data. ZZ test data only.
- Tests first for every task; run integration files one at a time (`--test-concurrency=1`) against the local test DB.
- Cancel window default 24 hours, grace 20 minutes (unchanged values).
- Consent wording unchanged: `To book, save a card. It is not charged now. ${salon} charges $${fee} if you miss your appointment or cancel less than ${hours} hours before it.`, with the fee being that stylist's.
- A fee is never charged automatically; only a person's Approve charges.
- Money in integer cents; `MIN_FEE_CENTS` (50) to 100000 as now.
- Migration additions go in `db/migrations/069-card-on-file.sql` and `api/_lib/ensure-schema.js` (`// 069:`), no `DO $$`, before `DROP_CLEAN_DOWNS_ONCE`.
- After the work: git log and diff on card 1k58pwrdap0 for Boss.

## Review Focus

1. **"First available" on the website** with stylists whose fees differ: the line under Book Me Now! cannot know the fee before a stylist is assigned. Ruling: it shows the salon policy's fee text; the manage page's card step and Stripe's page show the assigned stylist's exact fee before any card is saved, and that is what is agreed and stored. Test in Task 3.
2. **A stylist changes their fee between the desk reading it and booking**: the desk's saved-card tick must be refused like a policy change. Test in Task 1 (`policyFee` checked with `policyVersion`).
3. **A fee already agreed on a booking** must not change when the stylist edits their fee later (the booking keeps `appointments.policy`). Test in Task 1.
4. **A chair with no login** (Tami's, Kim's): Luis via Chief, 2026-12-01 (Boss channel 80140071492226): no fees until that stylist has a login, and no owner workaround. So the policy does not cover a chair with no login at all (no card asked, no fee flagged), "has a login" meaning `chairLoginSql` (a chair linked to a login, or matched to one by first name, as Dina's is). Test in Task 1.

**Added before Task 1 (Boss channel 80140071492226):** Task 0, the stylist who left is named nowhere in the repository (code, migrations, docs, tests), checked by `tests/former-stylist.test.js` by md5; any live-database cleanup is noted for deploy time.
5. **The alert must not fire** for a visit checked in, done, cancelled, already a no-show, or not yet 20 minutes past its start. Test in Task 5.

---

### Task 1: The fee is the stylist's

**Files:**
- Modify: `db/migrations/069-card-on-file.sql`, `api/_lib/ensure-schema.js` (add `ALTER TABLE stylists ADD COLUMN IF NOT EXISTS noshow_fee_cents integer`)
- Modify: `api/staff/_routes/profile.js` (`servicesFrom` keeps `noShowFee`)
- Modify: `api/_lib/roster.js` (`syncStylist` and the no-login save write `stylists.noshow_fee_cents`)
- Modify: `api/_lib/tenant.js` (all three loaders select `noshow_fees`), `api/_lib/card-hold.js` (`withPolicy` loads it too)
- Modify: `api/_lib/noshow-policy.js` (`policyFor` uses the stylist's fee)
- Modify: `api/_lib/card-codes.js` (`useSavedCard` also refuses a changed fee: `policyFee`), `api/staff/_routes/book.js`, `api/staff/_routes/appointment.js` (pass `body.policyFee`)
- Test: `tests/noshow-fee-stylist.integration.test.js` (new), `tests/noshow-policy.test.js` (if present, else in the new file)

**Interfaces:**
- Produces: `servicesFrom(v).noShowFee` (number of dollars, two decimals, or `null`); `stylists.noshow_fee_cents` (int or NULL); `tenant.noshow_fees` (`{[slug]: cents}`, `{}` when none); `policyFor(tenant, slug)` returns `{...policy, feeCents: tenant.noshow_fees?.[slug] ?? policy.feeCents}`; `useSavedCard(..., { policyVersion, policyFee })`.

- [ ] **Step 1: Write the failing tests**
  - `servicesFrom({ noShowFee: '30' }).noShowFee === 30`; `''`/`null` gives `null`; `0.25` and `1001` throw 400 ("A no-show fee is at least $0.50 and no more than $1,000.").
  - `policyFor({ noshow_policy: ON_25, noshow_fees: { 'zz-a': 4000 } }, 'zz-a').feeCents === 4000`; for `'zz-b'` it is 2500; `consentText` for `zz-a` says `$40`.
  - Integration: a stylist saves `noShowFee: 40` through `PATCH /api/staff/profile`; `stylists.noshow_fee_cents` is 4000; a held online booking with them stores `policy.feeCents === 4000` and its consent `$40`; a later save of 50 leaves that booking's `policy.feeCents` at 4000; a no-show on it flags `amount_cents === 4000`.
  - Desk: `card: 'saved'` with `policyFee` 2500 for a stylist whose fee is 4000 is refused 409 `POLICY_CHANGED`.
- [ ] **Step 2: Run them and see them fail** (`node --test --test-concurrency=1 tests/noshow-fee-stylist.integration.test.js`)
- [ ] **Step 3: Implement** as in Interfaces. The tenant loaders read it as `(SELECT coalesce(jsonb_object_agg(s.slug, s.noshow_fee_cents) FILTER (WHERE s.noshow_fee_cents IS NOT NULL), '{}'::jsonb) FROM stylists s WHERE s.tenant_id = tenants.id AND to_jsonb(s) ? 'noshow_fee_cents') AS noshow_fees`, so a database before 069 answers `{}`.
- [ ] **Step 4: Run the new file, then card-hold, desk-card, appointment-card, fee-flag; all pass**
- [ ] **Step 5: Commit** "Card on file: each stylist's own no-show fee"

### Task 2: The fee beside the prices (console)

**Files:**
- Modify: `staff/index.html` (the shared Services & pricing control in `#memberWork`, painted by `paintServices`, read by `readServices`: a "No-show & late-cancel fee" dollars field after the kinds; placeholder is the salon policy's fee (`$25.00` when that is the salon's), saved as `noShowFee`; the policy card in Money says "Each stylist can set their own fee in their settings; this is the fee for anyone who has not."; `I18N_ES` entries)
- Modify: the desk and Karen card step send `policyFee` with `policyVersion` (the fee they showed)
- Test: `tests/card-on-file-ui.test.js`

**Interfaces:**
- Consumes: Task 1's `noShowFee` in `/api/staff/profile` and `/api/staff/team` replies and saves; salon fee from `GET /api/staff/money` (`policy.feeCents`).

- [ ] **Step 1: Failing UI tests**: the field exists in the shared control (so My Settings, Team and onboarding all have it); `readServices()` returns `noShowFee`; the money card's help line is present; desk and Karen requests include `policyFee`.
- [ ] **Step 2: Run, see fail.** **Step 3: Implement.** **Step 4: Run card-on-file-ui and staff-profile-ui; pass.**
- [ ] **Step 5: Commit** "Card on file: the no-show fee beside each stylist's prices"

### Task 3: The website says the chosen stylist's fee

**Files:**
- Modify: `api/services.js` (`cardPolicy.consentBy = {slug: text}` for every covered stylist with their own fee; `consentText` stays the salon fee's)
- Modify: the `ss-card-step` script in the static head of `index.html` and the eight other pages with the survey (`grep -l "ss-card-step" *.html`): the line is `cardPolicy.consentBy[slug] || cardPolicy.consentText`
- Test: `tests/site-card-step.test.js`, `tests/noshow-fee-stylist.integration.test.js`

- [ ] **Step 1: Failing tests**: `/api/services` gives `consentBy['zz-a']` with `$40` and none for a stylist on the salon fee; every page's script reads `consentBy` (one test over all nine files).
- [ ] **Step 2: Run, see fail.** **Step 3: Implement.** **Step 4: Run; pass.**
- [ ] **Step 5: Commit** "Card on file: the website names the chosen stylist's fee"

### Task 4: The stylist approves their own client's fee

**Files:**
- Modify: `api/_lib/fees.js` (`canReviewFees(user)` is replaced by `canDecideFee(user, chair, fee)`: true only when `inChair(chair, appt.stylist_id)`; approve, waive and Try again use it; the owner, admin and managers see every fee they see now but decide only their own chair's)
- Modify: `api/staff/_routes/money.js` (GET answers `canDecide` per fee row; PATCH uses the new rule; refund and resend stay owner/admin)
- Modify: `staff/index.html` (Approve/Waive/Try again only on rows marked `canDecide`; the note reads "The stylist decides each no-show fee for their own clients."; a fee on a chair with no login says "This stylist has no login yet, so nobody can approve this fee.")
- Test: `tests/fee-review.integration.test.js` (rewrite the who-decides tests; approvals in the money tests go through the chair's login), `tests/fee-settle.integration.test.js` (its one owner approve), `tests/card-on-file-ui.test.js`

- [ ] **Step 1: Failing tests**: the stylist approves and waives a fee on their own chair (200); the owner gets 403 for that fee; a stylist gets 404 for another chair's; a chair with no login lists `canDecide: false` for everyone; refund is still owner/admin only.
- [ ] **Step 2: Run, see fail.** **Step 3: Implement.** **Step 4: Run fee-review, fee-settle, fee-flag, card-on-file-ui; pass.**
- [ ] **Step 5: Commit** "Card on file: the stylist approves their own client's fee"

### Task 5: "Is this a no-show?"

**Files:**
- Modify: `api/staff/_routes/diary.js` (reply carries `noShowAfterMin`: the active policy's `graceMin`, else 20)
- Modify: `staff/index.html` (`dayCard`, the Week grid card and the Week list row add `late` and a red "No-show?" mark when `status === 'booked' && !checkedInAt && now >= start + noShowAfterMin`; Appt. Book's count line adds "N may be no-shows"; the ticket shows a red line "Not checked in 20 minutes after the start. Mark a no-show if they did not come." over its No Show button; redrawn by the existing two-minute quiet reload; `I18N_ES`)
- Test: `tests/card-on-file-ui.test.js` (the rule as a pure function `mayBeNoShow(a, now, afterMin)`), `tests/hours.integration.test.js` or a diary test for `noShowAfterMin`

- [ ] **Step 1: Failing tests**: `mayBeNoShow` true at start+20 for a booked visit not checked in; false at +19, checked in, completed, cancelled, no_show; diary sends 20 with no policy and the policy's grace with one.
- [ ] **Step 2: Run, see fail.** **Step 3: Implement.** **Step 4: Run; pass.**
- [ ] **Step 5: Commit** "Appt. Book: 'Is this a no-show?' 20 minutes after the start"

### Finish

- [ ] Full suite one file at a time; expect everything but the known CRLF test to pass.
- [ ] Update Karen's guide (`api/_lib/karen-knowledge.js`) for the per-stylist fee, the alert and who approves.
- [ ] git log and diff (secret-scanned) on card 1k58pwrdap0 for Boss; no push.
