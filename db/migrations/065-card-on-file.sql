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
  error text
);
CREATE INDEX IF NOT EXISTS fee_charges_tenant_status_idx ON fee_charges (tenant_id, status);
CREATE TABLE IF NOT EXISTS fee_transfers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  fee_charge_id uuid NOT NULL REFERENCES fee_charges(id),
  kind text NOT NULL CHECK (kind IN ('stylist','salon','booth_rent')),
  destination text NOT NULL,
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
  kind text NOT NULL CHECK (kind IN ('accrual','holdback','restore','refund_fee')),
  period_start date,
  period_end date,
  amount_cents integer NOT NULL,
  fee_charge_id uuid REFERENCES fee_charges(id),
  created_at timestamptz DEFAULT now()
);
ALTER TABLE holdback_ledger ADD COLUMN IF NOT EXISTS period_end date;
CREATE UNIQUE INDEX IF NOT EXISTS holdback_ledger_accrual_once ON holdback_ledger (stylist_id, period_start) WHERE kind = 'accrual';
CREATE INDEX IF NOT EXISTS holdback_ledger_stylist_period_idx ON holdback_ledger (stylist_id, period_start);
CREATE TABLE IF NOT EXISTS stripe_events (
  id text PRIMARY KEY,
  type text,
  received_at timestamptz DEFAULT now()
);
