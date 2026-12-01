-- Card on file, no-show fees, stylist splits and booth rent (2026-11-24).
-- Every amount and percentage is a stored setting: nothing here has a
-- default fee, rent or share. noshow_policy NULL means the policy is off.
-- Money is integer cents. Appointment status is untouched (the enum stays);
-- fee states live in fee_charges.status.
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS noshow_policy jsonb;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS pay_settings jsonb NOT NULL DEFAULT '{}';
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS stripe_customer_id text;
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS hold_until timestamptz;
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS checkout_session_id text;
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS card_pm_id text;
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS card_brand text;
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS card_last4 text;
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS card_saved_at timestamptz;
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS consent_at timestamptz;
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS policy jsonb;
ALTER TABLE stylists ADD COLUMN IF NOT EXISTS pay_type text CHECK (pay_type IN ('commission','booth_renter'));
ALTER TABLE stylists ADD COLUMN IF NOT EXISTS stylist_pct numeric(5,2) CHECK (stylist_pct BETWEEN 0 AND 100);
ALTER TABLE stylists ADD COLUMN IF NOT EXISTS rent_cents integer CHECK (rent_cents >= 0);
ALTER TABLE stylists ADD COLUMN IF NOT EXISTS rent_period text CHECK (rent_period IN ('week','month'));
ALTER TABLE stylists ADD COLUMN IF NOT EXISTS rent_starts_on date;
CREATE TABLE IF NOT EXISTS fee_charges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  appointment_id uuid NOT NULL UNIQUE REFERENCES appointments(id) ON DELETE RESTRICT,
  stylist_id uuid,
  kind text NOT NULL CHECK (kind IN ('no_show','late_cancel')),
  amount_cents integer NOT NULL CHECK (amount_cents > 0),
  status text NOT NULL DEFAULT 'pending_review' CHECK (status IN ('pending_review','waived','charging','succeeded','failed','requires_action','refunded','disputed','dispute_lost')),
  arrangement jsonb,
  flagged_by uuid,
  flagged_via text,
  flagged_at timestamptz DEFAULT now(),
  decided_by uuid,
  decided_at timestamptz,
  payment_intent_id text,
  charge_id text,
  stripe_fee_cents integer,
  refunded_cents integer NOT NULL DEFAULT 0,
  error text,
  attempts integer NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS fee_charges_tenant_status_idx ON fee_charges (tenant_id, status);
CREATE TABLE IF NOT EXISTS fee_transfers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  fee_charge_id uuid NOT NULL REFERENCES fee_charges(id),
  kind text NOT NULL CHECK (kind IN ('stylist','salon','booth_rent')),
  destination text,
  amount_cents integer NOT NULL CHECK (amount_cents > 0),
  transfer_id text,
  reversed_cents integer NOT NULL DEFAULT 0,
  UNIQUE (fee_charge_id, kind)
);
CREATE TABLE IF NOT EXISTS holdback_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  stylist_id uuid NOT NULL REFERENCES stylists(id),
  owed_to text NOT NULL CHECK (owed_to IN ('salon','platform')),
  kind text NOT NULL,
  period_start date,
  period_end date,
  amount_cents integer NOT NULL,
  fee_charge_id uuid REFERENCES fee_charges(id),
  created_at timestamptz DEFAULT now(),
  CONSTRAINT holdback_ledger_kind_check CHECK (kind IN ('accrual','holdback','restore','refund_fee','payment','adjustment','dispute_fee')),
  CONSTRAINT holdback_ledger_accrual_period_check CHECK (kind <> 'accrual' OR (period_start IS NOT NULL AND period_end IS NOT NULL)),
  CONSTRAINT holdback_ledger_sign_check CHECK ((kind <> 'payment' OR (amount_cents < 0 AND owed_to = 'salon')) AND (kind <> 'dispute_fee' OR amount_cents > 0))
);
ALTER TABLE holdback_ledger ADD COLUMN IF NOT EXISTS period_end date;
CREATE UNIQUE INDEX IF NOT EXISTS holdback_ledger_accrual_once ON holdback_ledger (stylist_id, period_start) WHERE kind = 'accrual';
CREATE INDEX IF NOT EXISTS holdback_ledger_stylist_period_idx ON holdback_ledger (stylist_id, period_start);
-- The first day rent may accrue from. Set to the day a rent arrangement is
-- saved or changed, so typing a start date in the past never creates back
-- rent, and a renter who was on commission in between is not charged rent for
-- those months. rent_starts_on then only fixes the weekday or day of month.
ALTER TABLE stylists ADD COLUMN IF NOT EXISTS rent_accrues_from date;
-- How many times a fee has been tried, so a retry can be capped.
ALTER TABLE fee_charges ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0;
-- A share is decided before it is sent: the destination is filled in when it goes.
ALTER TABLE fee_transfers ALTER COLUMN destination DROP NOT NULL;
-- More ledger kinds: rent paid outside the app (cash, a bank transfer) as a
-- negative payment owed to the salon, a signed correction, and a dispute fee.
ALTER TABLE holdback_ledger DROP CONSTRAINT IF EXISTS holdback_ledger_kind_check;
ALTER TABLE holdback_ledger ADD CONSTRAINT holdback_ledger_kind_check CHECK (kind IN ('accrual','holdback','restore','refund_fee','payment','adjustment','dispute_fee'));
-- An accrual's end is what keeps a schedule change from charging a day twice.
ALTER TABLE holdback_ledger DROP CONSTRAINT IF EXISTS holdback_ledger_accrual_period_check;
ALTER TABLE holdback_ledger ADD CONSTRAINT holdback_ledger_accrual_period_check CHECK (kind <> 'accrual' OR (period_start IS NOT NULL AND period_end IS NOT NULL));
ALTER TABLE holdback_ledger DROP CONSTRAINT IF EXISTS holdback_ledger_sign_check;
ALTER TABLE holdback_ledger ADD CONSTRAINT holdback_ledger_sign_check CHECK ((kind <> 'payment' OR (amount_cents < 0 AND owed_to = 'salon')) AND (kind <> 'dispute_fee' OR amount_cents > 0));
-- A retried webhook or a double tap must not withhold twice for one fee.
CREATE UNIQUE INDEX IF NOT EXISTS holdback_ledger_holdback_once ON holdback_ledger (fee_charge_id) WHERE kind = 'holdback';
-- One Stripe payment belongs to one fee, so a webhook finds exactly one row.
CREATE UNIQUE INDEX IF NOT EXISTS fee_charges_payment_intent_once ON fee_charges (payment_intent_id) WHERE payment_intent_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS stripe_events (
  id text PRIMARY KEY,
  type text,
  received_at timestamptz DEFAULT now()
);
-- The client's saved card, which a returning client may reuse (a code or a
-- link proves it is them; the card itself never leaves Stripe).
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS card_pm_id text;
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS card_brand text;
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS card_last4 text;
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS card_exp_month integer;
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS card_exp_year integer;
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS card_saved_at timestamptz;
-- How an appointment got its card, and who at the desk attached a saved one.
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS card_source text CHECK (card_source IN ('new','saved_code','saved_link','saved_desk'));
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS card_confirmed_by uuid;
-- Each stylist's own no-show and late-cancel fee (Luis, 2026-12-01), in
-- cents, copied from what they type beside their prices; null is the salon's.
ALTER TABLE stylists ADD COLUMN IF NOT EXISTS noshow_fee_cents integer CHECK (noshow_fee_cents BETWEEN 50 AND 100000);
-- Whose hold it is comes from main's booked_session_id (066): only the
-- session that booked it is handed the way to finish the booking, so typing
-- somebody else's email gets nothing of theirs.
-- One-time codes that let a returning client reuse their saved card.
CREATE TABLE IF NOT EXISTS card_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  appointment_id uuid NOT NULL,
  code_hash text NOT NULL,
  channel text NOT NULL CHECK (channel IN ('email','sms')),
  expires_at timestamptz NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS card_codes_appointment_idx ON card_codes (appointment_id);
-- Finds the holds to release without scanning every appointment.
CREATE INDEX IF NOT EXISTS appointments_hold_until_idx ON appointments (hold_until) WHERE hold_until IS NOT NULL;
-- Opening the manage page's card step gives the guest a fresh hold, once:
-- marked here, so reloading the page cannot keep a time held for ever.
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS hold_extended_at timestamptz;
-- A code that matched: card-use asks for one verified in the last minutes and
-- not yet spent (used_at), so the proof is the server's, never the browser's.
ALTER TABLE card_codes ADD COLUMN IF NOT EXISTS verified_at timestamptz;
-- Where a saved card's code (or the salon's card link) may go: the email and
-- phone the client had when the card was saved, kept with the card. The
-- contact's own email and phone can change under a later booking; these only
-- change when a new card is saved.
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS card_email text;
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS card_phone text;
-- The open Checkout for a held booking, so asking again returns the same page
-- instead of making another (and holding the time longer).
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS checkout_url text;
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS checkout_expires_at timestamptz;
-- The attempt whose failure the salon has been told about. A failed charge
-- can be seen twice, by the approve's own reply and by Stripe's webhook, and
-- whichever claims this first sends the one alert for that attempt.
ALTER TABLE fee_charges ADD COLUMN IF NOT EXISTS alerted_attempt integer;
-- When the fee's charge was made (Stripe's own time), so every ledger row a
-- split, a refund or a dispute writes is tagged with the rent period that held
-- the charge, however late the refund comes.
ALTER TABLE fee_charges ADD COLUMN IF NOT EXISTS charged_at timestamptz;
-- A lost dispute's fee, read from the dispute's balance transactions, and who
-- carried it under the salon's setting at the time.
ALTER TABLE fee_charges ADD COLUMN IF NOT EXISTS dispute_fee_cents integer CHECK (dispute_fee_cents >= 0);
ALTER TABLE fee_charges ADD COLUMN IF NOT EXISTS dispute_fee_payer text CHECK (dispute_fee_payer IN ('salon','stylist','platform'));
-- What a fee's split kept on the platform to pay off a stylist's refund fee:
-- one such payoff per fee, so a retried webhook cannot take it twice.
CREATE UNIQUE INDEX IF NOT EXISTS holdback_ledger_payoff_once ON holdback_ledger (fee_charge_id) WHERE kind = 'refund_fee' AND amount_cents < 0;
-- Stripe said no to a share for good (a destination that cannot receive, a
-- restricted account): kept, so the share is no longer read as on its way
-- and a refund can still reduce it. Resend clears it.
ALTER TABLE fee_transfers ADD COLUMN IF NOT EXISTS send_error text;
-- The refunded total a console refund was asking Stripe for when its answer
-- was lost. Until it is cleared, a retry first asks Stripe whether that
-- refund went through, so it is never made a second time.
ALTER TABLE fee_charges ADD COLUMN IF NOT EXISTS refund_target_cents integer;
-- The PaymentIntent the salon was told about when a guest was charged and
-- nothing could be paid out (a waived fee, an earlier attempt, a charge that
-- did not match): one alert for each, whoever hears of it first.
ALTER TABLE fee_charges ADD COLUMN IF NOT EXISTS paid_alert_pi text;
-- A share whose send got no clear answer (it may exist at Stripe), so Resend
-- never sends it again; and the fresh key a Resend gave a share Stripe
-- refused or that had nowhere to go, counted, so a retry of that Resend
-- reuses its own key and a later one gets the next.
ALTER TABLE fee_transfers ADD COLUMN IF NOT EXISTS send_unknown text;
ALTER TABLE fee_transfers ADD COLUMN IF NOT EXISTS send_key text;
ALTER TABLE fee_transfers ADD COLUMN IF NOT EXISTS resend_n integer NOT NULL DEFAULT 0;
-- When a share's send began (the marker committed before Stripe hears of
-- it, so a killed process leaves it unknown), Stripe showing a share with
-- other figures than were sent, and when the salon was told about that.
ALTER TABLE fee_transfers ADD COLUMN IF NOT EXISTS send_started_at timestamptz;
ALTER TABLE fee_transfers ADD COLUMN IF NOT EXISTS send_mismatch text;
ALTER TABLE fee_transfers ADD COLUMN IF NOT EXISTS mismatch_alerted_at timestamptz;
-- When the app last asked Stripe for a share whose outcome is unknown (the
-- send, or a retry under its key): a share is looked for in its transfer
-- group only once no request for it can still be running at Stripe.
ALTER TABLE fee_transfers ADD COLUMN IF NOT EXISTS send_tried_at timestamptz;
-- The Stripe customer the appointment's card was saved under. A fee is
-- charged with it, never the contact's current one: a relink or a merge can
-- give the visit a contact whose customer does not hold this card.
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS card_customer_id text;
-- Taking a share back is booked first and settled with Stripe after, one
-- share at a time, each result kept as it comes: how much of reversed_cents
-- Stripe has been asked about, what it refused to give back (owed by that
-- party instead, as an adjustment), why, and when the salon was told.
ALTER TABLE fee_transfers ADD COLUMN IF NOT EXISTS reverse_settled_cents integer NOT NULL DEFAULT 0;
ALTER TABLE fee_transfers ADD COLUMN IF NOT EXISTS reverse_refused_cents integer NOT NULL DEFAULT 0;
ALTER TABLE fee_transfers ADD COLUMN IF NOT EXISTS reverse_error text;
ALTER TABLE fee_transfers ADD COLUMN IF NOT EXISTS reverse_alerted_at timestamptz;
-- A webhook event counts as handled only once this is set. A row without it,
-- five minutes old, is a run that was killed part way, and Stripe's resend of
-- that event runs it again (every handler is safe twice).
ALTER TABLE stripe_events ADD COLUMN IF NOT EXISTS processed_at timestamptz;
-- When the ticket last sent the card link, so it is resent at most once every
-- ten minutes.
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS card_link_sent_at timestamptz;
-- One "your time was released" notice per visit, held by the database.
CREATE UNIQUE INDEX IF NOT EXISTS message_sends_hold_released_once ON message_sends (appointment_id) WHERE kind = 'hold_released';
