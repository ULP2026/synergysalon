# Card on File and No-Show Fees Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An online booking with a stylist under the salon's no-show policy is held until the guest saves a card (never charged at booking); a no-show or a cancel inside the window is flagged, approved by a manager, charged off-session, and split between stylist and salon by the stylist's arrangement, with booth rent held back.

**Architecture:** SynergyApp's Stripe (the platform) owns the Customer and the saved card (Checkout in setup mode, hosted by Stripe so a design export cannot break it). Fees are separate charges and transfers: one off-session PaymentIntent on the platform, then Transfers with `source_transaction` to the stylist's Express account and the salon's account. One signed webhook, routed through the staff router (the project is at Vercel's 12-function limit), is the only proof of a saved card or a paid fee. Pure modules decide the money (policy, split, rent); route files only move it.

**Tech Stack:** Node ESM on Vercel, Postgres (Supabase), plain `fetch` to Stripe (`api/_lib/stripe.js`, no SDK), `node --test`, stand-in Stripe through `setStripeTransport`.

**Spec:** `docs/superpowers/specs/2026-11-23-card-on-file-spec.md` (from ClickUp 1k58pwrdap0). Read `CLAUDE.md` sections "Booking", "Staff console" (Tickets, Moving), and Payroll under "The round of 2026-11-05".

## Status (updated 2026-11-24)

- **Done (local branch, reviewed):** Tasks 1, 2 and 3, commits a963d3d..00ddad6, sent to Boss as git log + diff.
- **Next, cleared to plan (Boss, Nov 23):** Tasks 4 to 12. **Still held:** any Stripe call with a real key, and the sandbox run (Task 13) until Boss says Cindy's invite is coming.
- **Luis's answers (Nov 23):** returning clients may reuse a saved card, matched to their client record and confirmed by a code or a card link sent to their own email/phone, last 4 shown first (Tasks 5, 7, 8); desk and Karen-by-text bookings need a card (Task 8); Stripe down shows "call the salon" (Tasks 5, 7); a late reschedule is not a late cancel (Task 9); managers review fees for their own chair only (Task 10); grace minutes are a setting (Task 2); the Stripe fee kept on a refund is always the stylist's, debited from their next payout (Task 11). Due date Fri Dec 4.
- **Settled earlier (Boss, Cindy):** commission X% is the stylist's share, less the Stripe fee; booth renters get 100% less the Stripe fee less rent owed, rent to the salon first; window default 24h; the salon is a Standard account through Connect with Stripe, stylists Express via Account Links.
- **Open with Luis:** can booth rent start before the day it is set up (built: no)? how is rent paid outside the app recorded (ledger kind `payment` exists, no screen yet)?

## Global Constraints

- Test mode only. No Stripe call leaves the machine until RJ's own restricted TEST key is in his `.env` (Task 13). Every test uses `setStripeTransport` and resets it to `null` in `finally`.
- No key, secret or account id in code, comments, commits, ClickUp or chat. New env var: `STRIPE_WEBHOOK_SECRET`. Existing: `STRIPE_SECRET_KEY`.
- Every amount and percentage is a stored setting. No default fee, rent or percentage in code: a salon starts with the policy **off** and no amount. Example values ($100, 60%, $200/week) appear only in tests.
- Money is integer cents everywhere. Percentages are stored as numeric with two decimals and applied with `Math.round` on cents.
- Appointment status values are the `appointment_status` enum: `booked`, `cancelled`, `completed`, `no_show`. Do not add enum values; new states live in new columns and tables with text CHECKs.
- Migration file `db/migrations/065-card-on-file.sql` has no `DO $$` blocks (`db/migrate.js` splits on `;`). Every statement is also appended to `STATEMENTS` in `api/_lib/ensure-schema.js` with a `// 065:` comment, **before** `DROP_CLEAN_DOWNS_ONCE`, which stays last.
- No new file directly under `api/` (12-function limit). New endpoints are staff-router entries in `api/staff/[action].js` or `kind`/`action` branches of existing functions.
- Cast every SQL parameter inside a function call (`$1::timestamptz`, `$2::int`), per CLAUDE.md's gotcha.
- Test data is `ZZ`: emails `zz-cof-%`, refs `ZZCOF%`, slugs `zz-cof-%`; removed before and after each handler test.
- Comments explain why. Guest-facing words follow the PMC; the consent text names the fee from settings and the window in hours.
- Work on branch `card-on-file` (worktree `C:\Users\pc\Claude\synergy-card-on-file`). Commit per task. **No push**: git log and diff go to Boss.

## Review Focus

- **Someone books with another person's email or phone.** A saved card is reused only after a code sent to the contact's own email/phone on record, or a card link sent there (never to what was typed), and the last 4 appear only after that proof; every fee is charged only to the card attached to that appointment. Tests in Tasks 5 and 7.
- **The policy changes between booking and the no-show.** The fee charged is the one the guest agreed to (the snapshot on the appointment), not today's setting. Test in Task 9.
- **A webhook arrives twice, late, or out of order** (setup completed after the hold expired; `payment_intent.succeeded` before the approve request returns). Each event acts once (`stripe_events`); a card saved after the hold was released does not resurrect the booking, and the guest is told the time was lost. Tests in Tasks 6 and 11.
- **The Stripe fee is larger than the stylist's share.** The stylist transfer floors at 0, the salon's share absorbs the shortfall, and nothing negative is ever sent; a fee larger than the charge is refused. Test in Task 3 (done).
- **Two managers press Approve together, or a manager reaches another chair's fee.** One PaymentIntent per attempt; a fee outside the reviewer's chair is 404. Test in Task 10.

---

### Task 1: Schema for card on file, fees, splits and rent

**Files:**
- Create: `db/migrations/065-card-on-file.sql`
- Modify: `api/_lib/ensure-schema.js` (append before `DROP_CLEAN_DOWNS_ONCE`)
- Test: `tests/card-on-file-schema.integration.test.js`

**Interfaces:**
- Produces (columns and tables later tasks rely on):
  - `tenants.noshow_policy jsonb` (null = off), `tenants.pay_settings jsonb NOT NULL DEFAULT '{}'`
  - `contacts.stripe_customer_id text`
  - `appointments`: `hold_until timestamptz`, `checkout_session_id text`, `card_pm_id text`, `card_brand text`, `card_last4 text`, `card_saved_at timestamptz`, `consent_at timestamptz`, `policy jsonb` (the snapshot)
  - `stylists`: `pay_type text CHECK (pay_type IN ('commission','booth_renter'))`, `stylist_pct numeric(5,2) CHECK (stylist_pct BETWEEN 0 AND 100)`, `rent_cents int CHECK (rent_cents >= 0)`, `rent_period text CHECK (rent_period IN ('week','month'))`, `rent_starts_on date`
  - `fee_charges(id uuid pk default gen_random_uuid(), tenant_id uuid NOT NULL, appointment_id uuid NOT NULL UNIQUE REFERENCES appointments ON DELETE RESTRICT, stylist_id uuid, kind text CHECK IN ('no_show','late_cancel'), amount_cents int CHECK > 0, status text CHECK IN ('pending_review','waived','charging','succeeded','failed','requires_action','refunded','disputed','dispute_lost'), arrangement jsonb, flagged_by uuid, flagged_via text, flagged_at timestamptz default now(), decided_by uuid, decided_at timestamptz, payment_intent_id text, charge_id text, stripe_fee_cents int, refunded_cents int NOT NULL DEFAULT 0, error text)`
  - `fee_transfers(id uuid pk, fee_charge_id uuid NOT NULL REFERENCES fee_charges, kind text CHECK IN ('stylist','salon','booth_rent'), destination text NOT NULL, amount_cents int CHECK > 0, transfer_id text, reversed_cents int NOT NULL DEFAULT 0, UNIQUE (fee_charge_id, kind))`
  - `holdback_ledger(id uuid pk, tenant_id uuid NOT NULL, stylist_id uuid NOT NULL, owed_to text NOT NULL CHECK IN ('salon','platform'), kind text CHECK IN ('accrual','holdback','restore','refund_fee'), period_start date, amount_cents int NOT NULL, fee_charge_id uuid, created_at timestamptz default now())` with a partial unique index on `(stylist_id, period_start) WHERE kind = 'accrual'`.
    - Sign: accrual and `refund_fee` are positive (owed), holdback is negative (paid), restore is positive.
    - Rent rows are `owed_to 'salon'`. A refund's kept Stripe fee is `owed_to 'platform'`, because the platform paid it.
  - `stripe_events(id text primary key, type text, received_at timestamptz default now())`

- [ ] **Step 1: Write the failing test** `ensureSchema creates the card-on-file columns and tables`: after `await ensureSchema()`, query `information_schema.columns` and assert each column above exists, and `to_regclass('fee_charges')`, `fee_transfers`, `holdback_ledger`, `stripe_events` are not null. Second test `a second fee for the same appointment is refused`: inside `BEGIN … ROLLBACK`, insert a ZZ appointment and two `fee_charges` rows for it; expect error code `23505`.
- [ ] **Step 2: Run** `npm test -- tests/card-on-file-schema.integration.test.js`. Expected: FAIL (column missing).
- [ ] **Step 3: Write `065-card-on-file.sql` and the matching `STATEMENTS` entries** (`ADD COLUMN IF NOT EXISTS`, `CREATE TABLE IF NOT EXISTS`, `CREATE UNIQUE INDEX IF NOT EXISTS`).
- [ ] **Step 4: Run** the same command. Expected: PASS. Then `npm test` and expect no new failures.
- [ ] **Step 5: Commit** `Card on file: schema for holds, fees, splits and booth rent (065)`.

### Task 2: The no-show policy and the money settings

**Files:**
- Create: `api/_lib/noshow-policy.js`
- Create: `api/staff/_routes/money.js`; register `'money': money` in `api/staff/[action].js`
- Test: `tests/noshow-policy.test.js`, `tests/money-settings.integration.test.js`

**Interfaces:**
- Produces:
  - `policyFrom(raw) -> null | { on: true, feeCents: int, windowHours: int, graceMin: int, stylists: string[] | null, version: int }`: cleans input; `null` unless on, `feeCents` 1..100000 (no default: a policy with no fee is off), `windowHours` 1..168 **defaulting to 24** when not given (Luis, Nov 20), `graceMin` 0..240. `stylists: null` means every stylist.
  - `policyFor(tenant, stylistSlug) -> policy | null`: reads `tenant.noshow_policy`.
  - `consentText(policy, salonName) -> string`: exact copy: `` `To book, save a card. It is not charged now. ${salonName} charges $${dollars} if you miss your appointment or cancel less than ${windowHours} hours before it.` `` (`dollars` without trailing `.00` for whole dollars).
  - `isLateCancel(startsAt: Date, now: Date, policy) -> boolean`: `startsAt - now < windowHours`.
  - `noShowFlagOpen(startsAt: Date, now: Date, policy) -> boolean`: `now >= startsAt + graceMin`.
  - `paySettingsFrom(raw) -> { disputeFeePayer: 'salon'|'stylist'|'platform', serviceFeePayer: 'stylist'|'salon', refundFeePayer: 'stylist'|'platform', rentCarryForward: boolean }`. Defaults: `'salon'`, `'stylist'`, `'stylist'`, `true`. The stylist pays the Stripe fee per Luis; the refund fee default is Cindy's (a); the rest are settings Luis may change.
  - `arrangementFrom(raw) -> null | { payType: 'commission', stylistPct } | { payType: 'booth_renter', rentCents, rentPeriod, rentStartsOn }`.
  - `GET /api/staff/money` (any staff; owner/admin get every stylist, anyone else their own chair) `-> { policy, paySettings, stylists: [{ slug, name, arrangement, rentDueCents, stripeReady }] }`.
  - `PATCH /api/staff/money` (owner/admin only, `canManageTeam`): `{ policy }`, `{ paySettings }`, or `{ stylist: slug, arrangement }`. Saving a policy whose fee, window or grace changed increments `version`.

- [ ] **Step 1: Write unit tests** in `tests/noshow-policy.test.js`: `policyFrom({on:false})` is `null`; `policyFrom({on:true, feeCents:0, windowHours:24})` is `null`; `policyFrom({on:true, feeCents:2500}).windowHours` is `24`; a valid policy keeps its values; `consentText({feeCents:2500, windowHours:24}, 'ZZ Salon')` equals the exact copy above with `$25` and `24 hours`; `isLateCancel` is true at 23h59m and false at exactly 24h; `noShowFlagOpen` with `graceMin: 20` is false at +19 min and true at +20 min.
- [ ] **Step 2: Run** `npm test -- tests/noshow-policy.test.js`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement `noshow-policy.js`.**
- [ ] **Step 4: Write the handler test** `tests/money-settings.integration.test.js` (fake `res`, `createSession` as in `tests/payroll.integration.test.js`): a stylist login gets 403 on PATCH; the owner saves `{policy:{on:true, feeCents:2500, windowHours:24, graceMin:20}}` and GET returns it with `version: 1`; saving the same values keeps `version: 1`; changing `feeCents` makes it `2`; the owner sets a ZZ stylist to `{payType:'commission', stylistPct:60}` and GET shows it.
- [ ] **Step 5: Implement `money.js`** (`handler({GET, PATCH})`, `assertSameOrigin`, `requireStaff`, `tenantForUser`; reads tenant columns with `to_jsonb(t)` as `_routes/stripe.js` does, because `tenantForUser` does not select them).
- [ ] **Step 6: Run** both tests. Expected: PASS.
- [ ] **Step 7: Commit** `Card on file: the no-show policy and stylist pay settings`.

### Task 3: The split and the booth-rent ledger

**Files:**
- Create: `api/_lib/split.js`, `api/_lib/rent.js`
- Test: `tests/split.test.js`, `tests/rent.integration.test.js`

**Interfaces:**
- Consumes: `arrangementFrom`, `paySettingsFrom` (Task 2).
- Note: `stylistPct` is the **stylist's** share (confirmed by Boss and Cindy, Nov 23).
- Produces:
  - `splitCharge({ grossCents, stripeFeeCents, arrangement, rentDueCents, platformDueCents }) -> { salonCents, stylistCents, rentCents, platformCents }`:
    1. For commission, `salonShare = grossCents - Math.round(grossCents * stylistPct / 100)`. For booth renters, `salonShare = 0`.
    2. `stylistShare = grossCents - salonShare - stripeFeeCents`. If it is below 0, add it to `salonShare` and set `stylistShare` to 0.
    3. `platformCents = Math.min(stylistShare, platformDueCents)`, for any stylist: a refund fee they carry, kept on the platform with no transfer.
    4. `rentCents = Math.min(stylistShare - platformCents, rentDueCents)`, for booth renters only.
    5. `stylistCents` is what is left.

    Invariant: `salonCents + stylistCents + rentCents + platformCents === grossCents - stripeFeeCents`.
  - `reversalsFor(transfers: [{kind, amount_cents, reversed_cents}], refundCents, grossCents) -> [{kind, cents}]`: proportional, `Math.round`, never more than what is left on each transfer.
  - `accrueRent(db, stylist, now: Date) -> void`: inserts one `accrual` row per period from `rent_starts_on` up to and including the period containing `now` (`ON CONFLICT DO NOTHING`). Weeks start on `rent_starts_on`'s weekday; months on its day of month (clamped to the month's last day).
  - `ledgerDue(db, stylistId, now: Date, { carryForward }) -> { rentCents, platformCents }`:
    - `rentCents` covers the `owed_to 'salon'` rows. With carry-forward it is the sum of all of them; without it, the current period's accrual plus the holdbacks and restores dated in that period. Either way it is floored at 0.
    - `platformCents` covers the `owed_to 'platform'` rows. It always carries forward and is floored at 0.
  - `rentStatement(db, stylistId, now) -> { periods: [{ periodStart, owedCents, withheldCents }], dueCents }`

- [ ] **Step 1: Write `tests/split.test.js`**, one test per spec case (Stripe fee `320` cents in the example):
  - `commission 60% on $100`: gives `{salonCents: 4000, stylistCents: 5680, rentCents: 0}`;
  - `booth renter, no rent due`: gives `{salonCents: 0, stylistCents: 9680, rentCents: 0}`;
  - `booth renter, $200 rent due, one $100 payment`: gives `{salonCents: 0, stylistCents: 0, rentCents: 9680}`;
  - `booth renter, $103.20 rent left`: gives `rentCents: 9680` and `stylistCents: 0`. On a second payment with `rentDueCents: 640` it gives `rentCents: 640, stylistCents: 9040`;
  - `fee larger than the stylist share` (gross 500, fee 320, commission 50%): gives `stylistCents: 0`, `salonCents: 180`;
  - case 9, Cindy's rule stated whole: commission 60% with $1.00 platform debit gives `{salonCents: 4000, platformCents: 100, stylistCents: 5580}`, and a booth renter with $50 rent owed gives `{rentCents: 5000, stylistCents: 4680}`;
  - `refund fee carried by a commission stylist`: platform due 320 on a $100 fee at 60% gives `platformCents: 320, stylistCents: 5360`;
  - the invariant holds for 200 random inputs;
  - `reversalsFor` with a half refund on `[stylist 5680, salon 4000]` gives `[2840, 2000]`.
- [ ] **Step 2: Run** `npm test -- tests/split.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement `split.js`.** It is pure, with no I/O.
- [ ] **Step 4: Write `tests/rent.integration.test.js`** (inside `BEGIN … ROLLBACK`). Each test runs on a ZZ booth renter with `rent_cents 20000`:
  - `weekly accrual`: with `rent_period 'week'` starting 2026-11-02, `accrueRent` at 2026-11-17 makes 3 rows, and running it again makes none;
  - `holdback lowers rent due`: a `holdback -9680` leaves `ledgerDue(...).rentCents = 50320`;
  - `platform debit`: a `refund_fee` row of 160 (`owed_to 'platform'`) shows as `platformCents: 160`, and it stays when carry-forward is off;
  - `monthly period`: with `rent_period 'month'` starting 2026-01-31, the February period starts on 2026-02-28;
  - `carry forward off`: last week's unpaid rent is not in `ledgerDue(...).rentCents`;
  - `rentStatement`: shows the withheld and owed figures.
- [ ] **Step 5: Implement `rent.js`.**
- [ ] **Step 6: Run** both tests. Expected: PASS.
- [ ] **Step 7: Commit** `Card on file: the split and the holdback ledger (spec cases 1 to 5 and 9)`.

### Task 4: Stripe calls and webhook signatures

**Files:**
- Modify: `api/_lib/stripe.js`
- Test: `tests/stripe-client.test.js`

**Interfaces:**
- Produces (all through the existing `call()`, so the stand-in sees them as `(method, path, params, headers)`):
  - `createCustomer({ name, email, phone, tenantId, contactId }) -> { id }` with idempotency key `cus-${contactId}`.
  - `createSetupCheckout({ customer, successUrl, cancelUrl, expiresAt: int unix, consentText, metadata }) -> { id, url }`: `mode=setup`, `currency=usd`, `payment_method_types[0]=card`, `custom_text[submit][message]=consentText`, `setup_intent_data[metadata]`, plus `metadata`.
  - `getCheckoutSession(id) -> session` with `expand[0]=setup_intent.payment_method`.
  - `chargeOffSession({ customer, paymentMethod, amountCents, group, metadata, idempotencyKey }) -> paymentIntent`: `confirm=true`, `off_session=true`, `currency=usd`, `transfer_group=group`.
  - `getCharge(id) -> charge` with `expand[0]=balance_transaction`.
  - `createTransfer` (existing) gains `sourceTransaction`.
  - `refundCharge({ charge, amountCents, idempotencyKey }) -> refund`.
  - `reverseTransfer({ transfer, amountCents, idempotencyKey }) -> reversal` (`POST /transfers/{id}/reversals`).
  - `createAccount` (existing, `:108`) sends `controller[stripe_dashboard][type]=express`, `controller[fees][payer]=application`, `controller[losses][payments]=application` and `controller[requirement_collection]=stripe` instead of `type=express`, plus `capabilities[transfers][requested]=true`.
  - **Stylist onboarding (Express + Account Links):** `POST /api/staff/payroll {action: 'connect'}` (existing) creates the account once per login, with idempotency key `acct-${staffUserId}`, and stores `staff_users.stripe_account_id`. It returns `accountLink(id, { refreshUrl, returnUrl })` with `type=account_onboarding` and `collect=eventually_due`.
    - `refreshUrl` mints a fresh link. `returnUrl` is `/settings?tab=money&stripe=return`.
    - A stylist whose `accountState` is not ready gets "Continue setup", meaning a new Account Link.
    - Money's Stylist pay card (Task 12) shows ready or not per stylist.
    - The salon is never onboarded here: it connects its Standard account through `_routes/stripe.js` (Connect with Stripe), unchanged.
  - `verifyWebhook(rawBody: string|Buffer, sigHeader: string, secret: string, nowSec: int, toleranceSec = 300) -> event` throws `StripeError` with code `bad_signature`. It checks HMAC-SHA256 over `` `${t}.${raw}` ``, accepts any matching `v1`, compares with `timingSafeEqual`, and refuses when `|nowSec - t| > toleranceSec`.

- [ ] **Step 1: Write `tests/stripe-client.test.js`.**
  - Each new function sends the expected method, path and key params to a recording transport.
  - `chargeOffSession` sends the `Idempotency-Key` header.
  - `createAccount` sends the four `controller[...]` keys and not `type`.
  - Payroll `connect` returns an Account Link with `type=account_onboarding`. Calling it twice creates one account and two links.
  - `verifyWebhook` accepts a body signed with a test secret.
  - It refuses a body changed by one byte, a signature older than 300 s, and a header with no `v1`.
- [ ] **Step 2: Run** `npm test -- tests/stripe-client.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement the functions.**
- [ ] **Step 4: Run** the stripe-client test, `tests/payroll.integration.test.js` and `tests/salon-stripe.integration.test.js`. Expected: PASS. The payroll test's fake asserts `createAccount` params, so update that assertion to the controller keys.
- [ ] **Step 5: Commit** `Card on file: Stripe calls for setup, off-session charges, refunds and signed webhooks`.

### Task 5: The hold, for every booking under the policy

**Files:**
- Create: `api/_lib/card-hold.js`
- Modify: `db/migrations/065-card-on-file.sql` and `api/_lib/ensure-schema.js` (065 is still undeployed; idempotent statements, no `DO $$` in the .sql, `DROP_CLEAN_DOWNS_ONCE` stays last)
- Modify: `api/enquiry.js` (booking at :292-410, reply at :419-429), `api/_lib/booking.js` (`createBooking`), `api/_lib/availability.js` (before reading appointments), `api/cron/reminders.js` (skip holds), and the daily `api/cron/sync.js` (release holds)
- Test: `tests/card-hold.integration.test.js`

**Interfaces:**
- Consumes: `policyFor`, `consentText` (Task 2); `createCustomer`, `createSetupCheckout` (Task 4).
- Produces, schema:
  - `contacts`: `card_pm_id text`, `card_brand text`, `card_last4 text`, `card_exp_month int`, `card_exp_year int`, `card_saved_at timestamptz`. This is the client's saved card, the one a returning client may reuse.
  - `appointments`: `card_source text CHECK (card_source IN ('new','saved_code','saved_link','saved_desk'))` and `card_confirmed_by uuid`, the staff login that attached a saved card at the desk.
  - `card_codes(id uuid pk, tenant_id uuid NOT NULL, contact_id uuid NOT NULL, appointment_id uuid NOT NULL, code_hash text NOT NULL, channel text NOT NULL CHECK (channel IN ('email','sms')), expires_at timestamptz NOT NULL, attempts int NOT NULL DEFAULT 0, used_at timestamptz, created_at timestamptz NOT NULL DEFAULT now())`.
- Produces, code:
  - `HOLD_MIN = { online: 35, staff: 1380, karen: 1380 }`. Online Checkout lasts at least 30 minutes, so the hold outlives it. A desk or Karen card link lasts 23 hours, inside Checkout's 24-hour maximum.
  - `holdApplies(tenant, stylistSlug) -> policy | null`, for **every** channel: online, desk and Karen alike (Luis, Nov 23).
  - `releaseExpiredHolds(db, tenantId) -> int`:
    - Cancels any row with `status='booked' AND hold_until < now()`, sets `cancelled_at`, and writes the note line "Released: no card saved".
    - Called first in `availableSlots`, in `createBooking`'s transaction before the insert, in the diary GET and in the daily cron.
  - `savedCardFor(db, contactId, now) -> { brand, last4, expMonth, expYear } | null`. Returns `null` when the card has expired or none is saved.
  - `startCardCheckout(db, tenant, appointmentId, { origin, expiresMin }) -> { url }`:
    - Creates the platform Customer once per contact (`contacts.stripe_customer_id`).
    - The session's `successUrl` is `${origin}/appointment?ref=…&t=…&card=saved`. Its `cancelUrl` is the same page with `&card=cancelled`.
    - Stores `checkout_session_id` and `consent_at`, and writes `policy` (the snapshot).
  - `cardStepUrl(db, tenant, appointment, { origin }) -> string`:
    - Returns the manage page `…&card=choose` when `savedCardFor` finds a card.
    - Otherwise it returns the Checkout URL.
    - It never reveals whether a saved card exists in any other way.
  - **`/api/enquiry`:**
    - With a policy, the appointment is inserted with `hold_until = now() + HOLD_MIN.online`, and no confirmation email or text is sent.
    - On `complete: true` the reply gains `cardRequired: true` and `cardUrl: cardStepUrl(...)`.
    - If Stripe is not ready, or the call fails, the reply is `bookingError: 'card_unavailable'` and the hold is cancelled. The website then says "call the salon" (Luis).
  - The reminder cron and every `sendConfirmation` caller skip `hold_until IS NOT NULL`.

- [ ] **Step 1: Write `tests/card-hold.integration.test.js`** (the real `enquiry` handler, the stand-in Stripe, and a ZZ stylist under a policy):
  - A booking under the policy is stored with `hold_until` set and sends no confirmation. On `complete: true` it replies `cardRequired: true` with the stand-in Checkout URL.
  - A returning client with a saved card gets `cardUrl` pointing at the manage page with `card=choose`. The reply contains no brand, last 4 or "has card" flag.
  - A booking without the policy behaves as today (`cardRequired: false`).
  - An expired hold is cancelled by `releaseExpiredHolds`, and `availableSlots` offers that time again.
  - Stripe not ready: the reply is `card_unavailable`, and no active appointment is left.
  - Same email, different person: the new appointment's `card_pm_id` stays empty. A card attaches only through Task 6 (a new card), Task 7 (a code) or Task 8 (a link or the desk).
- [ ] **Step 2: Run** the test. Expected: FAIL.
- [ ] **Step 3: Implement** the schema additions, `card-hold.js`, and the enquiry, booking, availability and cron changes.
- [ ] **Step 4: Run** the new test plus the schema, booking, lead-capture and synergy-calendar tests, with `--test-force-exit`. Expected: PASS, with the existing tests unchanged (no policy is set for them).
- [ ] **Step 5: Commit** `Card on file: bookings under the policy are held until a card is saved`.

### Task 6: The Stripe webhook confirms the card

**Files:**
- Create: `api/staff/_routes/stripe-hook.js`; register it as `'stripe-hook'` in `api/staff/[action].js`
- Modify: `api/_lib/card-hold.js`
- Test: `tests/stripe-hook.integration.test.js`

**Interfaces:**
- Consumes: `verifyWebhook` (Task 4); `settleFee` and `onRefund`/`onDispute` (Task 11). They are no-ops until Task 11 fills them in.
- Produces:
  - `export default async function stripeHook(req, res)`, with no session:
    - Reads the raw body from the stream **before anything touches `req.body`**. Falls back to `req.body` when Vercel already holds it as a string or Buffer.
    - Verifies the signature with `STRIPE_WEBHOOK_SECRET`. Answers 400 on a bad signature and 503 when the secret is unset.
    - Inserts `stripe_events(id)` with `ON CONFLICT DO NOTHING`, and answers 200 without acting when the row already exists.
    - Dispatches by `event.type`.
  - `confirmCard(db, session) -> 'confirmed' | 'released' | 'ignored'`. Handles `checkout.session.completed` in setup mode, with `setup_intent.succeeded` as the fallback.
    - **Live hold:**
      - Stores `card_pm_id`, brand, last 4, `card_saved_at` and `card_source 'new'` on the appointment.
      - Copies the card onto the contact (`contacts.card_*`, `card_on_file = true`), so the client can reuse it next time.
      - Clears `hold_until` and sends the confirmation through `sendConfirmation`.
    - **Hold already released:**
      - Stores nothing on the appointment. The card is still saved to the contact, because the client chose to save it.
      - Emails the client "Your time was released before your card was saved. Please book again".
      - Returns `'released'`.
  - Router check: `api/staff/[action].js` must not read `req.body` for `stripe-hook`. The test drives the router export, not just the route.
  - Other events:
    - `account.updated`, `transfer.created` and `transfer.reversed` are only recorded in `stripe_events`.
    - `payment_intent.payment_failed` and `payment_intent.requires_action` set the fee as Task 10's synchronous path does, with one alert per fee.

- [ ] **Step 1: Write the test.**
  - A correctly signed `checkout.session.completed` confirms a ZZ hold, copies the card to the contact, and sends one confirmation.
  - The same event sent again sends nothing more.
  - A bad signature gets 400.
  - A completed session for a released hold returns `released` and leaves the slot free.
  - The router passes a raw `Readable` body through untouched.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `Card on file: a signed Stripe webhook confirms the held booking and keeps the card`.

### Task 7: The website, the manage page, and reusing a saved card with a code

**Files:**
- Modify: the booking adapter in the static head of all nine pages with the popup.
  - `grep -l "ss-bk-confirm" *.html` lists them. In `index.html` the adapter is at :68-608, `ENDPOINT` at :73 and `send()` at :257-298.
  - Apply one identical patch to each.
- Modify: `appointment.html`; `api/appointment.js` (new POST actions and the `card=` states; DELETE warns about a late cancel)
- Create: `api/_lib/card-codes.js`
- Test: `tests/site-card-step.test.js` (static), `tests/appointment-card.integration.test.js`

**Interfaces:**
- Consumes: the `/api/enquiry` reply (Task 5); `startCardCheckout`, `savedCardFor`, `isLateCancel` and `consentText` (Tasks 2 and 5).
- Produces:
  - **Adapter:**
    - When the reply has `cardUrl`, sets `window.location.href = cardUrl` and does not answer `ss-bk-result` (no confetti for an unconfirmed booking).
    - On `bookingError: 'card_unavailable'`, answers `{ok: false, error: 'Online booking is unavailable right now. Please call 813.654.2055.'}`.
  - **Consent line:**
    - `/api/services` gains `salon.cardPolicy: { consentText, stylists } | null`.
    - The adapter puts the consent line (`<p id="ss-bk-consent">`) under step 6's button while the chosen stylist is covered.
    - It puts the line back whenever it goes missing, as it does for `ss-bk-polish`, because the template redraws.
  - **Codes** (`card-codes.js`):
    - `sendCardCode(db, tenant, appointment) -> { channel, hint }`.
      - Sends a 6-digit code to the email **on the contact's record**, or by text when there is no email and SMS consent is recorded. Never to anything the guest typed in this booking if it differs from the record.
      - Stores only `sha256(code + appointment id)`.
      - The code lasts 10 minutes. Sending is limited to 3 times per appointment per hour.
      - `hint` is masked: `j•••@g•••.com` or `•••-0170`.
    - `verifyCardCode(db, appointment, code) -> { brand, last4, expMonth, expYear }`.
      - At most 5 attempts per code, compared with `timingSafeEqual`, and each code can be used once.
      - A wrong code or a 6th attempt gets 400 "That code didn't match." No information about the card is returned until the code matches.
  - **Card links** (desk and Karen, Task 8):
    - `cardLinkToken(appointmentId, expiresAt)`: an HMAC with `SESSION_SECRET || TOKEN_KEY`, the same as `_routes/stripe.js`'s `makeState`.
    - The manage page accepts it as `&c=`. Because the link was sent to the contact's own email or phone, opening it proves who they are without a code.
  - **Manage page:**
    - `card=choose`: "Use my card on file" or "Add a new card".
      - Without `c=`, the first choice sends a code, asks for it, then shows "Visa •••• 4242, expires 08/28. Use this card?". Confirm runs `POST {action:'card-use'}`.
      - With a valid `c=`, it shows that card directly with the same confirm button.
      - "Add a new card" runs `POST {action:'card'}`, which returns the Checkout URL.
    - `card-use`:
      - Attaches the contact's saved card to this appointment (`card_source` `saved_code` or `saved_link`), clears the hold, and records the new `consent_at` and `policy`.
      - Then sends the confirmation.
      - Refused with 409 when the hold has already been released.
    - `card=saved`: polls `GET /api/appointment` every 2 s for up to 30 s and shows "You're booked" once `cardSaved: true`.
    - `card=cancelled`: "Your time is held until <time>. Save a card to confirm it."
    - Before a cancel inside the window, shows the fee from the appointment's snapshot.
  - `GET /api/appointment` gains `cardSaved`, `holdUntil`, `lateCancelFeeCents | null` and `canUseSavedCard: boolean`.
    - With a valid `c=` it also gains the saved card's brand, last 4 and expiry.
    - Without one it never returns them.

- [ ] **Step 1: Write `tests/site-card-step.test.js`.**
  - All nine pages carry an identical adapter block.
  - The block contains `ss-bk-consent` and the redirect on `cardUrl`.
  - No page's template contains `ss-bk-consent`.
- [ ] **Step 2: Write `tests/appointment-card.integration.test.js`.**
  - `card` on a live hold returns a URL, and returns 409 on a released hold.
  - `sendCardCode` goes to the address on the record, not to an email typed differently in the booking.
  - A wrong code 5 times locks the code. The right code returns the brand and last 4, and the code cannot be used twice.
  - Before a code is verified, neither `GET` nor any error message reveals the brand or last 4.
  - A valid `c=` shows the card without a code. A tampered or expired `c=` is refused.
  - `card-use` attaches the card with `card_source 'saved_code'`, clears the hold and sends one confirmation.
  - `GET` reports `lateCancelFeeCents` 23 hours before the visit and `null` 25 hours before.
- [ ] **Step 3: Run both.** Expected: FAIL.
- [ ] **Step 4: Implement.** Write the adapter change once in a scratch script that applies it to all nine pages. Use string operations, never a regex (CLAUDE.md's `/` gotcha).
- [ ] **Step 5: Run both, then `grep -c leadconnectorhq *.html`.** Expected: PASS, and 0 on every page.
- [ ] **Step 6: Commit** `Card on file: website card step, manage page, and a saved card reused only after a code`.

### Task 8: Desk and Karen bookings need a card too

**Files:**
- Modify: `api/staff/_routes/book.js` (the desk's New appointment), `api/staff/_routes/appointment.js` (ticket actions), `api/_lib/karen-sms.js` (`bookIt`, `deskBook`) and `api/_lib/karen-actions.js` (Karen in the app hands bookings to the steps; no change unless it books)
- Test: `tests/desk-card.integration.test.js`

**Interfaces:**
- Consumes: `holdApplies`, `savedCardFor`, `HOLD_MIN` (Task 5); `cardLinkToken` (Task 7).
- Produces:
  - **Desk booking:** `POST /api/staff/book` takes `card: 'saved' | 'link'` when the stylist is covered. Without it, the request gets 400 "This stylist needs a card on file."
    - `'saved'` needs `cardConfirmed: true`, meaning the client confirmed the last 4. It attaches the contact's saved card (`card_source 'saved_desk'`, `card_confirmed_by` = the staff login) and confirms the booking at once.
    - `'link'` books with `hold_until = now() + HOLD_MIN.staff` and sends the card link: the manage page with `card=choose&c=…`, by email, or by text when consent is on record. The hold confirms through Task 6 or Task 7.
  - **Ticket actions:** `POST /api/staff/appointment {action: 'card-link' | 'card-saved', cardConfirmed}` work for a held visit, the same way as above.
  - **Karen by text:**
    - For a covered stylist she never confirms on a plain YES.
    - She books with the staff hold and texts the client the card link, "Tap to confirm your card: <link>". The link page shows their saved card to confirm, or lets them add one.
    - This applies to her own client bookings and to `deskBook` by team members.
    - A team member's desk booking by text tells them "Booked, waiting for the client's card."

- [ ] **Step 1: Write the test.**
  - A desk booking for a covered stylist without `card` returns 400.
  - `'saved'` without `cardConfirmed` returns 400. With it, the booking is confirmed and `card_confirmed_by` is recorded.
  - `'link'` creates a hold of 23 hours and sends one email containing a valid `c=` token.
  - A Karen text booking for a covered stylist creates a hold and sends a text with the link. It does not book on YES.
  - A stylist who is not covered books as today.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS. Run the existing karen-sms and booking tests unchanged.
- [ ] **Step 5: Commit** `Card on file: desk and Karen bookings for covered stylists wait for a card`.

### Task 9: Flagging a no-show or a late cancel

**Files:**
- Create: `api/_lib/fees.js`
- Modify: `api/staff/_routes/appointment.js` (`applyAppointmentAction`: `no_show` :168, `cancel` :171, `delete` :196-204), `api/appointment.js` (guest DELETE :217-247), `api/_lib/karen-sms.js` (`cancelIt` :698)
- Test: `tests/fee-flag.integration.test.js`

**Interfaces:**
- Consumes: `isLateCancel`, `noShowFlagOpen` (Task 2); `fee_charges` (Task 1).
- Produces:
  - `flagFee(db, tenant, appointmentRow, kind: 'no_show'|'late_cancel', { userId = null, via: 'staff'|'guest'|'karen' }) -> feeRow | null`.
    - It flags only when the appointment has `card_pm_id` and a `policy` snapshot. For a late cancel it also needs `isLateCancel` to be true at the moment of cancelling.
    - It inserts a `pending_review` row with `amount_cents` taken from the **snapshot** and `arrangement` from the stylist's row at that moment, `ON CONFLICT (appointment_id) DO NOTHING`.
    - It runs inside the caller's transaction.
  - **Moves never flag** (Luis: a late reschedule is not a late cancel). That covers every move path: the guest's, the desk's (including drag and drop) and Karen's.
  - **Early no-show:** marking a `no_show` before `noShowFlagOpen` throws `HttpError(409, 'A no-show can be marked <graceMin> minutes after the start.')`. This applies only when the appointment has a card under a policy.
  - **Delete with a fee row:** the request gets 409 "This visit has a no-show fee on it; waive or settle it first", checked **before** `removeGoogleCopies` runs. With `ON DELETE RESTRICT`, the Google copy would otherwise be lost while the appointment stayed.
  - **Ticket payment:** `ticketFor` returns `payment` as `{ status: 'not_tracked' | 'awaiting_card' | 'card_saved' | 'fee_pending' | 'fee_waived' | 'fee_paid' | 'fee_failed' | 'fee_refunded', card: { brand, last4 } | null, fee: { id, kind, amountCents, status, error } | null }`.

- [ ] **Step 1: Write the test** (stand-in Stripe, ZZ appointments with a saved card):
  - Staff `no_show` 25 minutes after the start, with `graceMin` 20: one `pending_review` row at the snapshot fee.
  - `no_show` 10 minutes after the start: 409.
  - Staff cancel 2 hours before: a `late_cancel` row.
  - Cancel 30 hours before: no row.
  - A move 2 hours before: no row.
  - Guest DELETE 3 hours before: a row with `flagged_via 'guest'`.
  - Karen `cancelIt` 3 hours before: a row with `flagged_via 'karen'`.
  - Policy changed after booking: the snapshot fee is still used.
  - Delete with a fee row: 409, and the Google copy is untouched.
  - No card on the appointment: no row, and today's behaviour.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `Card on file: no-shows and late cancels go to review, at the fee the guest agreed`.

### Task 10: Manager review, the off-session charge, and Try again

**Files:**
- Modify: `api/_lib/fees.js`, `api/staff/_routes/money.js`
- Test: `tests/fee-review.integration.test.js`

**Interfaces:**
- Consumes: `chargeOffSession` (Task 4); `seesAll`, `chairOf` (`api/_lib/scope.js`).
- Produces:
  - **Who reviews:**
    - Owners and admins (`seesAll`) review every fee.
    - A **manager reviews only fees on their own chair** (`chairOf`), per Luis on Nov 23. A manager with no chair sees none.
    - A stylist can flag a fee but never approve one.
  - `GET /api/staff/money?fees=pending|recent` returns `[{ id, ref, client, stylist, kind, amountCents, status, flaggedAt, flaggedBy, error }]`, within that scope.
  - `PATCH /api/staff/money {fee: id, action: 'approve'|'waive'|'retry'}`. A fee outside the reviewer's scope returns 404.
  - `approveFee(tenant, user, feeId) -> feeRow`:
    1. In a transaction, runs `SELECT … FOR UPDATE`. The fee must be `pending_review`, or `failed`/`requires_action` for a retry. Sets `charging`, `decided_by` and `decided_at`, and increments `attempts`.
    2. After the commit, calls `chargeOffSession` with:
       - `idempotencyKey` `fee-${id}-a${attempts}`
       - `group` `booking_${appointmentId}`
       - metadata `{fee, booking, stylist, tenant}`
    3. Stores `payment_intent_id`. `succeeded` waits for the webhook (Task 11).
    4. On a card error, sets `failed` with Stripe's message, or `requires_action` for `authentication_required`. Emails the salon's reply-to inbox once, with no card details. There is no automatic retry.
  - `waiveFee(tenant, user, feeId)` works only from `pending_review`, `failed` or `requires_action`.

- [ ] **Step 1: Write the test.**
  - A stylist PATCH approve gets 403.
  - A manager can see and approve a fee on their own chair. A fee on another chair returns 404 and is not in their list.
  - An owner sees every fee.
  - An approve calls the stand-in once, with `off_session=true`, the snapshot amount and `transfer_group booking_<id>`.
  - Two approves at the same time make one stand-in call.
  - A decline sets `failed` and sends one alert.
  - A retry after a failure uses a new idempotency key and succeeds.
  - A waive from `pending_review` never calls Stripe.
  - Together these cover spec case 7 up to the charge.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `Card on file: managers approve or waive fees on their own chair; one charge, Try again on failure`.

### Task 11: Settling a fee, refunds and disputes

**Files:**
- Modify: `api/_lib/fees.js`, `api/staff/_routes/stripe-hook.js`
- Test: `tests/fee-settle.integration.test.js`

**Interfaces:**
- Consumes: `splitCharge`, `reversalsFor`, `accrueRent`, `ledgerDue` (Task 3); `getCharge`, `createTransfer`, `refundCharge`, `reverseTransfer` (Task 4).
- Produces:
  - `settleFee(db, paymentIntent) -> void` handles `payment_intent.succeeded`:
    1. Finds the fee by `payment_intent_id`, or by `metadata.fee` if the webhook arrived before the approve reply.
    2. Takes the Stripe fee from `getCharge(latest_charge).balance_transaction.fee`.
    3. Uses `arrangement` from the fee row (spec case 6).
    4. Runs `ledgerDue` with `paySettings.rentCarryForward`, after `accrueRent` for booth renters, and passes `rentCents` and `platformCents` to `splitCharge`.
       - The platform's part stays on the platform with no transfer, and a negative `refund_fee` row pays it off.
    5. **Tags every ledger row it writes with the accrual whose `[period_start, period_end)` holds the charge time.** If no accrual holds it, uses the latest accrual. It does not use `periodStartFor`, which can name a period with no accrual right after a schedule change.
    6. Writes `fee_transfers` rows before calling Stripe. A missing destination is stored as null.
       - Each `createTransfer` uses `sourceTransaction`, the group, and `idempotencyKey` `fee-${id}-${kind}`. Rent transfers carry `metadata[type]=booth_rent`.
       - Zero amounts are skipped.
    7. Writes a `holdback` row for the rent, unique per fee, and sets the fee to `succeeded`.
    8. Destinations:
       - The stylist is `staff_users.stripe_account_id`, reached through `stylists.staff_user_id`.
       - The salon is `tenants.stripe_account_id`, its Standard account.
       - If either is missing, that share stays unsent and the fee shows `error: 'payout_pending'`.
  - `refundFee(tenant, user, feeId, amountCents)` (owner/admin, `PATCH {fee, action:'refund', amountCents}`):
    1. Calls `refundCharge`.
    2. Runs `reverseTransfer` for each `reversalsFor` line.
    3. Writes a `restore` row for the reversed rent, plus a matching row that restores the refunded share of any **platform-kept** amount (`reversalsFor` covers transfers only).
    4. Sets `refunded_cents`.
    5. **Always** writes a `refund_fee` row (`owed_to 'platform'`) for the Stripe fee kept on the refunded part, `Math.round(stripe_fee_cents * refundCents / amount_cents)`. Luis settled this on Nov 23: the stylist carries it, debited from their next payout.
    6. Sets `refunded` once the whole fee is refunded.
    7. A `charge.refunded` webhook reconciles a refund made in Stripe's dashboard the same way.
  - `onDispute(db, event)`:
    - `created`: sets `disputed`. No further transfers happen.
    - `closed` with `lost`: reverses both transfers in full and restores the rent. Sets `dispute_lost`. Records the dispute fee per `paySettings.disputeFeePayer` as a `dispute_fee` ledger row when the stylist carries it.
    - `won`: sets the fee back to `succeeded`.

- [ ] **Step 1: Write the test**, one test per spec case, each driven end to end from a signed `payment_intent.succeeded`:
  - **Cases 1–7:**
    - Case 1: 5680 and 4000.
    - Case 2: one transfer of 9680.
    - Cases 3 and 4: rent cleared first, and the statement figures.
    - Case 5: monthly.
    - Case 6: the arrangement snapshot is used.
    - Case 7: completes Task 10's flow.
  - **Case 8 and refunds:**
    - Case 8: a half refund reverses both transfers by half and restores the rent.
    - **Luis's refund case:** a half refund writes a `refund_fee` row for half the Stripe fee, and the stylist's next fee withholds it on the platform.
  - **Ledger tagging:** after a schedule change, a holdback is tagged with an accrual that exists.
  - **Webhooks and payouts:** a webhook sent twice makes no second transfer, and a salon with no account gets `payout_pending`.
  - **Disputes:** a lost dispute reverses both transfers.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `Card on file: fees split by arrangement, booth rent withheld, refunds and disputes reversed`.

### Task 12: The console

**Files:**
- Modify: `staff/index.html`:
  - the Money pane (`#set-payment` :4831, `renderFinance()` :7811);
  - New appointment's client step (`BOOK_STEPS`, `bookGo`);
  - the ticket's `ticketPayment(a)` :10018-10023 and the ticket buttons :10070-10085;
  - Appt. Book cards;
  - `I18N_ES` entries for every new phrase.
- Modify: `api/_lib/karen-knowledge.js` (`APP_GUIDE`), `CLAUDE.md` (a "Card on file" section in Booking), `documentation.html` (Money)
- Test: `tests/card-on-file-ui.test.js` (static, like `tests/staff-profile-ui.test.js`)

**Interfaces:**
- Consumes: `GET`/`PATCH /api/staff/money` (Tasks 2, 10 and 11), the desk card choices (Task 8), and the ticket's `payment` (Task 9).
- Produces, on Money:
  - **No-show policy card** (`#nsCard`). The owner and admins edit it; everyone can read it.
    - It holds on/off, the fee, the window in hours, the grace minutes, which stylists are covered, and the consent text as guests will see it.
    - It **sends only the fields that changed**, so a deactivated stylist left in the stored list never blocks a save. An empty stylist list is refused ("Choose at least one stylist, or switch the policy off").
  - **Stylist pay card** (`#payCard`, owner and admin). Commission or booth renter for each stylist, with their %, or their rent amount, period and start. It shows the rent owed and the platform debit, and whether each stylist has a Stripe account.
  - **Fees to review card** (`#feeCard`). The owner and admins see every fee; a manager sees only their own chair.
    - Each row has Approve, Waive and Try again. Paid fees also have Refund.
- Produces, on desk booking, the ticket and Appt. Book:
  - **Client step:** New appointment's client step for a covered stylist shows "Card on file: Visa •••• 4242". It offers a "Client confirmed the last 4" tick, or **Send card link**.
  - **Payment line:** the ticket's Payment line reads one of:
    - "Awaiting card · until 3:45 PM"
    - "Card saved · Visa •••• 4242"
    - "No-show fee awaiting review"
    - "Fee paid"
    - "Fee failed: <reason>"
    - "Waived"

    A held visit also offers Send card link and Use saved card.
  - **Appt. Book:** a held visit's card reads "Awaiting card".

- [ ] **Step 1: Write the static test.**
  - The three card ids exist.
  - `ticketPayment` handles every `payment.status` from Task 9.
  - The client step contains the confirm tick and Send card link.
  - Every new English phrase has an `I18N_ES` entry.
  - `APP_GUIDE` mentions "No-show policy", "Fees to review" and "card link".
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Then, with the console running against a test database, check at 1440, 1024, 768, 390 and 360px that nothing overflows.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `Card on file: Money settings, the review queue, desk card choices and the ticket's payment line`.

### Task 13: Test-mode run against SynergyApp's sandbox (gated)

Starts only when Boss confirms that RJ has his own restricted TEST key and webhook secret in his `.env`. Neither is ever pasted into chat, the card or a commit.

**Files:** none changed. The output is evidence on ClickUp 1k58pwrdap0.

- [ ] **Step 1: Check the environment.** Print only the prefix of `STRIPE_SECRET_KEY` to confirm it starts with `rk_test_` or `sk_test_`. Print only the length of `STRIPE_WEBHOOK_SECRET` to confirm it is set.
- [ ] **Step 2: Create test accounts.** In the sandbox:
  - Two Express stylist accounts, through Stripe's test onboarding.
  - The salon's Standard test account, connected through Connect with Stripe.

  Put them on ZZ rows only.
- [ ] **Step 3: Forward events.** Run `stripe listen --forward-to localhost:<port>/api/staff/stripe-hook` against a local `vercel dev` and a test database.
- [ ] **Step 4: Run each scenario with test cards.**
  - **Online booking with `4242 4242 4242 4242`:** $0 is charged and the booking is confirmed.
  - **A returning client:** the code arrives, the last 4 are shown, the card is reused and the booking is confirmed.
  - **Desk and Karen:** a desk booking by card link, a desk booking with a saved card after the confirm tick, and a Karen-by-text booking by link.
  - **Cancels:** a late cancel is approved, the fee is charged and split; an on-time cancel charges nothing; a late reschedule charges nothing.
  - **Problem cards:**
    - `4000 0000 0000 0341` attaches, then declines. The fee shows Failed, then Try again works.
    - `4000 0027 6000 3184` needs authentication and shows Requires action.
  - **Refunds and disputes:** a refund, including the refund-fee debit, and a test dispute with `4000 0000 0000 0259`.
- [ ] **Step 5: Collect evidence** for spec cases 1 to 9, Luis's refund case and Chief's three checks:
  - Stripe test dashboard screenshots, with account IDs cropped.
  - The app's ticket and Money screens.
- [ ] **Step 6: Remove all ZZ data and draft the card comment.** Show the draft to RJ before posting. Send the git log and diff to Boss. No push.
