# Card on File and No-Show Fees Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An online booking with a stylist under the salon's no-show policy is held until the guest saves a card (never charged at booking); a no-show or a cancel inside the window is flagged, approved by a manager, charged off-session, and split between stylist and salon by the stylist's arrangement, with booth rent held back.

**Architecture:** SynergyApp's Stripe (the platform) owns the Customer and the saved card (Checkout in setup mode, hosted by Stripe so a design export cannot break it). Fees are separate charges and transfers: one off-session PaymentIntent on the platform, then Transfers with `source_transaction` to the stylist's Express account and the salon's account. One signed webhook, routed through the staff router (the project is at Vercel's 12-function limit), is the only proof of a saved card or a paid fee. Pure modules decide the money (policy, split, rent); route files only move it.

**Tech Stack:** Node ESM on Vercel, Postgres (Supabase), plain `fetch` to Stripe (`api/_lib/stripe.js`, no SDK), `node --test`, stand-in Stripe through `setStripeTransport`.

**Spec:** `docs/superpowers/specs/2026-11-23-card-on-file-spec.md` (from ClickUp 1k58pwrdap0). Read `CLAUDE.md` sections "Booking", "Staff console" (Tickets, Moving), and Payroll under "The round of 2026-11-05".

## Status (Boss's review, 2026-11-23)

- **Cleared now, local branch only, no Stripe calls, no push:** Tasks 1, 2 and 3 (data and settings, then the split and holdback ledger with every test case).
- **Held until Luis's and Cindy's answers are posted on the card:** Tasks 4 to 11, meaning the Stripe calls, the booking hold, the website, flagging, manager review, settlement and the console. The sandbox run (Task 12) is held until Luis answers and Boss says the invite is coming.
- **Settled by the review and Cindy's answers:**
  - Commission X% is the stylist's share, less the Stripe fee, and the salon gets the rest.
  - A booth renter gets 100%, less the Stripe fee, less any rent owed, which goes to the salon first.
  - The window defaults to 24 hours in the setting.
  - The salon is a **Standard** account connected through the existing Connect with Stripe button (`tenants.stripe_account_id`), in test and at go-live alike. Stylists are Express.
  - The Stripe fee kept on a refund is a per-salon setting: (a) the stylist carries it as a debit on the holdback ledger, taken from their next payout (the default), or (b) the platform absorbs it.

## Global Constraints

- Test mode only. No Stripe call leaves the machine until RJ's own restricted TEST key is in his `.env` (Task 12). Every test uses `setStripeTransport` and resets it to `null` in `finally`.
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

- **Someone books with another person's email.** The fee must be charged only to the card saved for *that* appointment (`appointments.card_pm_id`), never to a card found by the contact's email. Test in Task 5.
- **The policy changes between booking and the no-show.** The fee charged is the one the guest agreed to (the snapshot on the appointment), not today's setting. Test in Task 8.
- **A webhook arrives twice, late, or out of order** (setup completed after the hold expired; `payment_intent.succeeded` before the approve request returns). Each event acts once (`stripe_events`); a card saved after the hold was released does not resurrect the booking, and the guest is told the time was lost. Tests in Tasks 6 and 10.
- **The Stripe fee is larger than the stylist's share** (a small fee on a low-percentage stylist). The stylist transfer floors at 0, the salon's share is reduced by the shortfall, and nothing negative is ever sent. Test in Task 3.
- **Two managers press Approve together, or Approve twice.** One PaymentIntent (idempotency key `fee-<id>`), one charge. Test in Task 9.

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
    - Money's Stylist pay card (Task 11) shows ready or not per stylist.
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

### Task 5: The hold on an online booking

**Files:**
- Create: `api/_lib/card-hold.js`
- Modify: `api/enquiry.js` (booking at :292-410, reply at :419-429), `api/_lib/booking.js` (`createBooking`), `api/_lib/availability.js` (before reading appointments), `api/cron/reminders.js` (skip holds), and the daily `api/cron/sync.js` (release holds)
- Test: `tests/card-hold.integration.test.js`

**Interfaces:**
- Consumes: `policyFor`, `consentText` (Task 2); `createCustomer`, `createSetupCheckout` (Task 4).
- Produces:
  - `HOLD_MIN = 35`. Stripe Checkout lasts at least 30 minutes, so the hold outlives it.
  - `holdApplies(tenant, stylistSlug, channel) -> policy | null`. Only for `channel === 'online'`.
  - `releaseExpiredHolds(db, tenantId) -> int`: cancels `status='booked' AND hold_until < now()`, sets `cancelled_at`, writes a note line "Released: no card saved". Called first in `availableSlots`, in `createBooking`'s transaction before the insert, in the diary GET and in the daily cron.
  - `startCardCheckout(db, tenant, appointmentId, { origin }) -> { url }`. It creates the platform Customer once per contact (`contacts.stripe_customer_id`) and creates the session with `expiresAt = now + 31 min`. `successUrl` is `${origin}/appointment?ref=…&t=…&card=saved`; `cancelUrl` is the same page with `&card=cancelled`. It stores `checkout_session_id` and `consent_at` (the moment the guest pressed Book Me Now!) and writes `policy` (the snapshot).
  - `/api/enquiry` reply gains `cardRequired: boolean` and `cardUrl: string | null`. With a policy, the appointment is inserted with `hold_until = now() + HOLD_MIN`, and **no confirmation email or text** is sent. `complete: true` with a policy runs `startCardCheckout`. If Stripe is not ready (`stripeReady()` false) or the call fails, the reply is `bookingError: 'card_unavailable'` and the hold is cancelled.
  - The reminder cron and `sendConfirmation` callers skip `hold_until IS NOT NULL`.

- [ ] **Step 1: Write `tests/card-hold.integration.test.js`** (the real `enquiry` handler, the stand-in Stripe and a ZZ stylist under a policy):
  - A booking under the policy: is stored with `hold_until` set, sends no confirmation (the stand-in `sendMessage` records none), and on `complete: true` replies `cardRequired: true` with the stand-in Checkout URL.
  - A booking without the policy: behaves as today, with `cardRequired: false`.
  - An expired hold: is cancelled by `releaseExpiredHolds`, and that time is offered again by `availableSlots`.
  - Stripe not ready: replies `card_unavailable` and leaves no active appointment.
  - Same email, different person: a second session using the first guest's email gets its own Checkout and its own `card_pm_id` slot, and the first guest's saved card is never copied onto the new appointment.
- [ ] **Step 2: Run** the test. Expected: FAIL.
- [ ] **Step 3: Implement** `card-hold.js` and the enquiry, booking, availability and cron changes.
- [ ] **Step 4: Run** the new test, then `npm test`. Expected: PASS, and the existing booking tests are unchanged, since no policy is set for them.
- [ ] **Step 5: Commit** `Card on file: online bookings under the policy are held until a card is saved`.

### Task 6: The Stripe webhook confirms the card

**Files:**
- Create: `api/staff/_routes/stripe-hook.js`; register it as `'stripe-hook'` in `api/staff/[action].js`
- Modify: `api/_lib/card-hold.js`
- Test: `tests/stripe-hook.integration.test.js`

**Interfaces:**
- Consumes: `verifyWebhook` (Task 4); `settleFee` and `onRefund`/`onDispute` (Task 10). Until Task 10 they are no-ops, and Task 10 fills them in.
- Produces:
  - `export default async function stripeHook(req, res)` with no session.
    - It reads the raw body from the stream **before anything touches `req.body`**, falling back to a string or Buffer `req.body` if Vercel already has one.
    - It verifies the signature with `STRIPE_WEBHOOK_SECRET` and answers 400 on a bad signature, 503 when the secret is unset.
    - It inserts `stripe_events(id)` with `ON CONFLICT DO NOTHING` and answers 200 without acting when the row already exists.
    - It dispatches by `event.type`.
  - `confirmCard(db, session) -> 'confirmed' | 'released' | 'ignored'`. It handles `checkout.session.completed` (mode setup), and `setup_intent.succeeded` as the fallback.
    - Live hold: stores `card_pm_id`, brand, last 4 and `card_saved_at`, clears `hold_until`, sets `contacts.card_on_file = true`, then sends the confirmation (email, and a text where consent allows) through `sendConfirmation`.
    - Hold already released: stores nothing on the appointment, emails the guest "Your time was released before your card was saved. Please book again", and returns `'released'`.
  - Router check: `api/staff/[action].js` must not read `req.body` for `stripe-hook`. The test drives the router export, not only the route.
  - Other events: `account.updated`, `transfer.created` and `transfer.reversed` are only recorded in `stripe_events` (readiness is read live by `accountState`). `payment_intent.payment_failed` and `payment_intent.requires_action` set the fee to `failed` / `requires_action` exactly as Task 9's synchronous path does, with one alert per fee.

- [ ] **Step 1: Write the test.**
  - A correctly signed `checkout.session.completed` confirms a ZZ hold and sends one confirmation.
  - The same event sent again sends nothing more.
  - A bad signature gets 400.
  - A completed session for a released hold returns `released` and leaves the slot free.
  - The router passes a raw `Readable` body through untouched.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `Card on file: a signed Stripe webhook confirms the held booking`.

### Task 7: The website and the guest's manage page

**Files:**
- Modify: the booking adapter in the static head of all nine pages with the popup. `grep -l "ss-bk-confirm" *.html` lists them; `index.html` has it at :68-608, `ENDPOINT` at :73 and `send()` at :257-298. Apply one identical patch to each.
- Modify: `appointment.html`; `api/appointment.js` (new `POST {action: 'card'}` and the `card=` states; DELETE warns about a late cancel)
- Test: `tests/site-card-step.test.js` (static) and `tests/appointment-card.integration.test.js`

**Interfaces:**
- Consumes: the `/api/enquiry` reply (Task 5); `startCardCheckout`, `isLateCancel` and `consentText` (Tasks 2 and 5).
- Produces:
  - **Adapter.** When the reply has `cardUrl`, the adapter sets `window.location.href = cardUrl` and does not answer `ss-bk-result` (no confetti for an unconfirmed booking). When it has `bookingError: 'card_unavailable'`, it answers `{ok: false, error: 'Online booking is unavailable right now. Please call 813.654.2055.'}`.
  - **Consent line.** `/api/services` gains `salon.cardPolicy: { consentText, stylists } | null`. The adapter puts the consent line (`<p id="ss-bk-consent">`) under step 6's button while the chosen stylist is covered. It is put back whenever missing, as `ss-bk-polish` is, because the template redraws.
  - **Manage page.**
    - `card=saved`: polls `GET /api/appointment` every 2 s for up to 30 s and shows "You're booked" once `cardSaved: true`. Otherwise it shows "We're confirming your card".
    - `card=cancelled`: shows "Your time is held until <time>. Save a card to confirm it." with a button that POSTs `{action:'card'}` and follows the returned `url`.
    - Before a cancel inside the window, it shows the fee from the appointment's snapshot.
  - `GET /api/appointment` gains `cardSaved`, `holdUntil` and `lateCancelFeeCents | null`.

- [ ] **Step 1: Write `tests/site-card-step.test.js`.**
  - Each of the nine pages contains the same adapter block, so the patch is byte-identical across pages.
  - The block contains `ss-bk-consent` and the redirect on `cardUrl`.
  - No page's template contains `ss-bk-consent`, because a script in the template never runs.
- [ ] **Step 2: Write `tests/appointment-card.integration.test.js`.**
  - `POST {action:'card'}` on a live hold returns a URL.
  - It returns 409 on a released hold.
  - `GET` reports `lateCancelFeeCents` 23 hours before the visit and `null` 25 hours before.
- [ ] **Step 3: Run both.** Expected: FAIL.
- [ ] **Step 4: Implement.** Write the adapter change once in a scratch script that applies it to all nine pages, using string operations, never a regex (CLAUDE.md's `\u002F` gotcha).
- [ ] **Step 5: Run both, then `grep -c leadconnectorhq *.html`.** Expected: PASS, and 0 on every page.
- [ ] **Step 6: Commit** `Card on file: the website sends covered guests to save a card; manage page states`.

### Task 8: Flagging a no-show or a late cancel

**Files:**
- Create: `api/_lib/fees.js`
- Modify: `api/staff/_routes/appointment.js` (`applyAppointmentAction`: `no_show` :168, `cancel` :171), `api/appointment.js` (guest DELETE :217-247), `api/_lib/karen-sms.js` (`cancelIt` :698)
- Test: `tests/fee-flag.integration.test.js`

**Interfaces:**
- Consumes: `isLateCancel`, `noShowFlagOpen` (Task 2); `fee_charges` (Task 1).
- Produces:
  - `flagFee(db, tenant, appointmentRow, kind: 'no_show'|'late_cancel', { userId = null, via: 'staff'|'guest'|'karen' }) -> feeRow | null`. It flags only when the appointment has `card_pm_id` and a `policy` snapshot, and for a late cancel only when `isLateCancel` is true at the moment of cancelling. It inserts a `pending_review` row with `amount_cents` from the **snapshot** and `arrangement` from the stylist's row at that moment, `ON CONFLICT (appointment_id) DO NOTHING`. It runs inside the caller's transaction.
  - A `no_show` before `noShowFlagOpen` throws `HttpError(409, 'A no-show can be marked <graceMin> minutes after the start.')`, but **only when the appointment has a card under a policy**. Visits without a card keep today's behaviour.
  - The ticket reply (`ticketFor`, :116-119) `payment` becomes `{ status: 'not_tracked' | 'card_saved' | 'fee_pending' | 'fee_waived' | 'fee_paid' | 'fee_failed' | 'fee_refunded', card: { brand, last4 } | null, fee: { id, kind, amountCents, status, error } | null }`.

- [ ] **Step 1: Write the test** (stand-in Stripe, ZZ appointments with a saved card):
  - Staff `no_show` 25 minutes after the start, `graceMin` 20: one `pending_review` row with the snapshot fee.
  - `no_show` 10 minutes after the start: 409.
  - Staff cancel 2 hours before: a `late_cancel` row.
  - Cancel 30 hours before: no row.
  - Guest DELETE 3 hours before: a row with `flagged_via 'guest'`.
  - Karen `cancelIt` 3 hours before: a row with `flagged_via 'karen'`.
  - Policy changed after booking: the snapshot fee is still used.
  - Appointment with no card: no row, and today's behaviour.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, then `npm test`.** Expected: PASS.
- [ ] **Step 5: Commit** `Card on file: no-shows and late cancels go to review, at the fee the guest agreed`.

### Task 9: Manager review, the off-session charge, and Try again

**Files:**
- Modify: `api/_lib/fees.js`, `api/staff/_routes/money.js` (the review queue lives with the money settings)
- Test: `tests/fee-review.integration.test.js`

**Interfaces:**
- Consumes: `chargeOffSession` (Task 4).
- Produces:
  - `REVIEWERS = ['owner', 'admin', 'manager']`. A manager sees the **whole salon's** queue, though managers see only their own chair elsewhere (proposed; on the card for Luis). A stylist may flag but never approve.
  - `GET /api/staff/money?fees=pending|recent` returns `[{ id, ref, client, stylist, kind, amountCents, status, flaggedAt, flaggedBy, error }]`.
  - `PATCH /api/staff/money {fee: id, action: 'approve'|'waive'|'retry'}`.
  - `approveFee(tenant, user, feeId) -> feeRow`:
    1. In a transaction, `SELECT … FOR UPDATE`, which must find `pending_review`, or `failed`/`requires_action` for a retry. It sets `charging`, `decided_by` and `decided_at`.
    2. After the commit, `chargeOffSession` with `idempotencyKey` `fee-${id}` (`fee-${id}-r${n}` for a retry), `group` `booking_${appointmentId}` and metadata `{fee, booking, stylist, tenant}`.
    3. Then it stores `payment_intent_id`. Status `succeeded` waits for the webhook (Task 10).
    4. On a card error it sets `failed` with Stripe's message, or `requires_action` for `authentication_required`, and emails the salon's reply-to inbox once (`sendKarenAlert` style, no card details). There is no automatic retry.
  - `waiveFee(tenant, user, feeId)` works only from `pending_review`, `failed` or `requires_action`.

- [ ] **Step 1: Write the test.**
  - A stylist PATCH approve returns 403.
  - A manager approve calls the stand-in once with `off_session=true`, the snapshot amount and `transfer_group booking_<id>`.
  - Two approves at the same time (`Promise.all`) make one stand-in call.
  - A decline sets `failed` with the message and sends one alert.
  - Retry after a failure uses a new idempotency key and succeeds.
  - Waive from `pending_review` sets `waived` and never calls Stripe.
  - This is spec case 7 up to the charge.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `Card on file: a manager approves or waives each fee; one charge, Try again on failure`.

### Task 10: Settling a fee, refunds and disputes

**Files:**
- Modify: `api/_lib/fees.js`, `api/staff/_routes/stripe-hook.js`
- Test: `tests/fee-settle.integration.test.js`

**Interfaces:**
- Consumes: `splitCharge`, `reversalsFor`, `accrueRent`, `ledgerDue` (Task 3); `getCharge`, `createTransfer`, `refundCharge`, `reverseTransfer` (Task 4).
- Produces:
  - `settleFee(db, paymentIntent) -> void` handles `payment_intent.succeeded`:
    1. Finds the fee by `payment_intent_id`, or by `metadata.fee` if the webhook beat the approve reply.
    2. Takes the Stripe fee from `getCharge(latest_charge).balance_transaction.fee`.
    3. Uses `arrangement` from the fee row, so a switch between booth renter and commission affects new fees only (spec case 6).
    4. Runs `ledgerDue` with `paySettings.rentCarryForward` (after `accrueRent` for booth renters) and passes `rentCents` and `platformCents` to `splitCharge`. The platform's part stays on the platform, with no transfer, and a negative `refund_fee` row pays it off.
    5. Calls `splitCharge` and writes `fee_transfers` rows before calling Stripe. Each `createTransfer` uses `sourceTransaction`, the group, `idempotencyKey` `fee-${id}-${kind}`, and `metadata[type]=booth_rent` for rent. Zero amounts are skipped.
    6. Writes a `holdback` ledger row for the rent and sets the fee to `succeeded`.
    7. Destinations: the stylist is `staff_users.stripe_account_id` through `stylists.staff_user_id`; the salon is `tenants.stripe_account_id`. If either is missing, the share stays on the platform, unsent, and the fee shows `error: 'payout_pending'`.
  - `refundFee(tenant, user, feeId, amountCents)` (owner/admin, `PATCH {fee, action:'refund', amountCents}`):
    1. Calls `refundCharge`.
    2. Runs `reverseTransfer` for each `reversalsFor` line.
    3. Writes a `restore` ledger row for the reversed rent and sets `refunded_cents`. When `paySettings.refundFeePayer` is `'stylist'`, it also writes a `refund_fee` row (`owed_to 'platform'`) for the Stripe fee kept on the refunded part, `Math.round(stripe_fee_cents * refundCents / amount_cents)`; when it is `'platform'`, nothing is written.
    4. Sets `refunded` once the whole fee is refunded.
    5. `charge.refunded` from the webhook reconciles a refund made in Stripe's dashboard the same way.
  - `onDispute(db, event)`:
    - On `charge.dispute.created`, sets `disputed`, and no further transfers are made for that fee.
    - On `charge.dispute.closed` with status `lost`, reverses both transfers in full, restores the rent, sets `dispute_lost`, and records who absorbs the dispute fee per `paySettings.disputeFeePayer`. If that is the stylist or salon, the amount is held as a ledger line on the next settlement.
    - On `won`, goes back to `succeeded`.

- [ ] **Step 1: Write the test**, with one test per spec case driven end to end from a signed `payment_intent.succeeded`:
  - case 1: commission 60% produces two transfers, 5680 and 4000;
  - case 2: booth renter, no rent, produces one transfer, 9680, and no salon transfer;
  - cases 3 and 4: rent at $200/week, then two more fees, gives rent cleared first and the statement figures;
  - case 5: the same on a monthly schedule;
  - case 6: switching after the flag keeps the arrangement snapshot;
  - case 7: completes the Task 9 flow;
  - case 8: a half refund reverses both transfers by half and restores rent;
  - a refund with `refundFeePayer 'stylist'` writes a `refund_fee` row for half the Stripe fee, and the stylist's next fee withholds it on the platform; with `'platform'` it writes no row;
  - the webhook arriving twice makes no second transfer;
  - with no salon account, the result is `payout_pending` and nothing is sent;
  - a lost dispute reverses both transfers.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, then `npm test`.** Expected: PASS.
- [ ] **Step 5: Commit** `Card on file: fees split by arrangement, booth rent withheld, refunds and disputes reversed`.

### Task 11: The console

**Files:**
- Modify: `staff/index.html`:
  - Settings, Money pane `#set-payment` :4831, `renderFinance()` :7811;
  - the ticket's `ticketPayment(a)` :10018-10023;
  - the ticket buttons :10070-10085;
  - Appt. Book cards;
  - `I18N_ES` entries for every new phrase.
- Modify: `api/_lib/karen-knowledge.js` (`APP_GUIDE`), `CLAUDE.md` (a "Card on file" section in Booking), `documentation.html` (Money)
- Test: `tests/card-on-file-ui.test.js` (static, like `tests/staff-profile-ui.test.js`)

**Interfaces:**
- Consumes: `GET`/`PATCH /api/staff/money` (Tasks 2, 9 and 10), and the ticket's `payment` (Task 8).
- Produces, on Money:
  - **No-show policy card** (`#nsCard`, owner/admin edit, everyone reads): on/off, fee, window in hours, no-show after (minutes), which stylists, and the consent text as guests will see it.
  - **Stylist pay card** (`#payCard`, owner/admin): each stylist's Commission or Booth renter, their %, or their rent amount, period and start. It also shows rent owed, and whether their Stripe is ready.
  - **Fees to review card** (`#feeCard`, owner/admin/manager): Approve, Waive and Try again on each row, and Refund on paid ones.
- Produces, on the ticket and Appt. Book:
  - The Payment line reads "Card saved · Visa •••• 4242", "No-show fee awaiting review", "Fee paid", "Fee failed: <reason>" or "Waived".
  - A held visit shows "Awaiting card · until 3:45 PM" on its Appt. Book card.

- [ ] **Step 1: Write the static test.**
  - The three card ids exist.
  - `ticketPayment` handles every `payment.status` from Task 8.
  - Every new English phrase has an `I18N_ES` entry.
  - `APP_GUIDE` mentions "No-show policy" and "Fees to review".
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Then check at 1440, 1024, 768, 390 and 360px, with the console running against a test database, that nothing overflows.
- [ ] **Step 4: Run, then `npm test`.** Expected: PASS.
- [ ] **Step 5: Commit** `Card on file: Money settings, the review queue, and the ticket's payment line`.

### Task 12: Test-mode run against SynergyApp's sandbox (gated)

Starts only when Boss confirms RJ has his own restricted TEST key and webhook secret in his `.env`. They must never be pasted into chat, the card or a commit.

**Files:** none changed. The output is evidence on ClickUp 1k58pwrdap0.

- [ ] **Step 1: Check the environment.** Confirm `STRIPE_SECRET_KEY` starts with `rk_test_` or `sk_test_` by printing the prefix only, and that `STRIPE_WEBHOOK_SECRET` is set by printing its length only.
- [ ] **Step 2: Create test accounts.** In the sandbox, create two Express stylist accounts and one salon stand-in with Stripe's test onboarding, and set them on ZZ rows only.
- [ ] **Step 3: Forward events.** Run `stripe listen --forward-to localhost:<port>/api/staff/stripe-hook` against a local `vercel dev` and a test database.
- [ ] **Step 4: Run each scenario with test cards.**
  - `4242 4242 4242 4242` saved at an online booking: $0 charged and the booking confirmed.
  - Late cancel: approved, the fee charged, and the split done.
  - On-time cancel: no charge.
  - `4000 0000 0000 0341` (attaches, then declines): Failed, then Try again.
  - `4000 0027 6000 3184` (authentication required): Requires action.
  - A refund, and a test dispute (`4000 0000 0000 0259`).
- [ ] **Step 5: Collect evidence for spec cases 1 to 8 and Chief's three checks.** Take Stripe test dashboard screenshots, with account ids cropped, and the app's ticket and Money screenshots.
- [ ] **Step 6: Remove all ZZ data and draft the card comment.** Show the draft to RJ before posting. Send git log and diff to Boss. No push.
