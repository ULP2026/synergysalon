-- Ticket payments (Luis, 2026-12-01 to 12-03, ClickUp 1k58pwrfa1g): taking
-- payment for a visit on its ticket, each person's balance, and the pay an
-- owner chooses while adding a stylist. Nothing here changes what the app does
-- until TICKET_CHECKOUT=on. Money is whole cents and no amount has a default.
-- The same statements are in api/_lib/ticket-schema.js (ensure-schema runs
-- them); tests/ticket-schema.integration.test.js keeps the two alike.

-- One row each time a visit is paid for, or tried. The live one (charging,
-- paid or disputed) is unique to the visit; a refused try stays as history
-- and the next try is a new row, so its id alone is Stripe's idempotency key.
-- The lines, the stylist and their pay are as they were at payment: a later
-- change to any of them never rewrites this money.
CREATE TABLE IF NOT EXISTS visit_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  appointment_id uuid NOT NULL REFERENCES appointments(id) ON DELETE RESTRICT,
  stylist_id uuid NOT NULL REFERENCES stylists(id),
  request_id uuid NOT NULL UNIQUE,
  method text NOT NULL CHECK (method IN ('card','cash','outside_card')),
  status text NOT NULL CHECK (status IN ('charging','paid','failed','requires_action','refunded','disputed','dispute_lost')),
  service_cents integer NOT NULL CHECK (service_cents >= 0),
  tip_cents integer NOT NULL CHECK (tip_cents >= 0),
  lines jsonb NOT NULL DEFAULT '[]',
  arrangement jsonb NOT NULL,
  kept_by text CHECK (kept_by IN ('salon','stylist')),
  card_pm_id text,
  card_customer_id text,
  card_brand text,
  card_last4 text,
  payment_intent_id text,
  charge_id text,
  charged_at timestamptz,
  stripe_fee_cents integer CHECK (stripe_fee_cents >= 0),
  rent_held_cents integer CHECK (rent_held_cents >= 0),
  refunded_cents integer NOT NULL DEFAULT 0 CHECK (refunded_cents >= 0),
  refund_target_cents integer,
  dispute_fee_cents integer CHECK (dispute_fee_cents >= 0),
  dispute_fee_payer text CHECK (dispute_fee_payer IN ('salon','stylist','platform')),
  authorized_by uuid,
  authorized_by_name text,
  authorized_at timestamptz NOT NULL DEFAULT now(),
  error text,
  alerted_at timestamptz,
  receipt_email text,
  receipt_claimed_at timestamptz,
  receipt_sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT visit_payments_amount_check CHECK (service_cents + tip_cents > 0 AND refunded_cents <= service_cents + tip_cents),
  CONSTRAINT visit_payments_kept_check CHECK ((method = 'card') = (kept_by IS NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS visit_payments_one_live ON visit_payments (appointment_id) WHERE status IN ('charging','paid','disputed');

CREATE UNIQUE INDEX IF NOT EXISTS visit_payments_intent_once ON visit_payments (payment_intent_id) WHERE payment_intent_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS visit_payments_visit_idx ON visit_payments (appointment_id, created_at);

CREATE INDEX IF NOT EXISTS visit_payments_stylist_idx ON visit_payments (stylist_id, created_at DESC);

-- Each person's balance, as signed cents that are only ever added: a visit's
-- rows belong to the chair (which outlives a login), pay the owner adds for
-- somebody without a chair belongs to the person. An undo is a row of its own
-- pointing at what it undoes, once.
CREATE TABLE IF NOT EXISTS balance_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  stylist_id uuid REFERENCES stylists(id),
  staff_user_id uuid,
  staff_name text,
  visit_payment_id uuid REFERENCES visit_payments(id),
  kind text NOT NULL CHECK (kind IN ('visit','refund','dispute','dispute_won','dispute_lost','dispute_fee','staff_pay','staff_pay_undo')),
  amount_cents integer NOT NULL,
  breakdown jsonb,
  note text,
  request_id uuid UNIQUE,
  undoes uuid UNIQUE REFERENCES balance_entries(id),
  created_by uuid,
  created_by_name text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT balance_entries_whose_check CHECK ((stylist_id IS NULL) <> (staff_user_id IS NULL))
);

CREATE INDEX IF NOT EXISTS balance_entries_stylist_idx ON balance_entries (stylist_id, created_at);

CREATE INDEX IF NOT EXISTS balance_entries_staff_idx ON balance_entries (staff_user_id, created_at);

CREATE INDEX IF NOT EXISTS balance_entries_payment_idx ON balance_entries (visit_payment_id);

-- Balances start at $0 when ticket payments go live, so only a cash out made
-- from the new balance may reduce it. It reduces the chair's, not the login's:
-- a chair given to another login must not be paid out a second time.
ALTER TABLE cashout_requests ADD COLUMN IF NOT EXISTS from_ledger boolean NOT NULL DEFAULT false;

ALTER TABLE cashout_requests ADD COLUMN IF NOT EXISTS stylist_id uuid;

-- Rent withheld from a paid visit, beside the rent withheld from a fee.
ALTER TABLE holdback_ledger ADD COLUMN IF NOT EXISTS visit_payment_id uuid REFERENCES visit_payments(id);

CREATE UNIQUE INDEX IF NOT EXISTS holdback_ledger_visit_once ON holdback_ledger (visit_payment_id) WHERE kind = 'holdback';

-- The pay chosen while adding a stylist, kept here until they have a chair
-- to carry it (the chair is made when they switch a service on).
ALTER TABLE staff_users ADD COLUMN IF NOT EXISTS pay_arrangement jsonb;

-- The database's own rule: a paid visit stays as it was paid for. Cancelling,
-- a no-show, a new price, other services or another chair are refused until
-- the payment is refunded, whichever part of the app asks. A service's
-- minutes may change (dragging the visit's edge). SYPAI is turned into a
-- plain answer by http.js.
CREATE OR REPLACE FUNCTION guard_paid_visit() RETURNS trigger LANGUAGE plpgsql AS $guard$
DECLARE
  was jsonb := (SELECT jsonb_agg(x - 'durationMin') FROM jsonb_array_elements(CASE WHEN jsonb_typeof(OLD.services) = 'array' THEN OLD.services ELSE '[]' END) x);
  now_is jsonb := (SELECT jsonb_agg(x - 'durationMin') FROM jsonb_array_elements(CASE WHEN jsonb_typeof(NEW.services) = 'array' THEN NEW.services ELSE '[]' END) x);
BEGIN
  IF ((NEW.status IS DISTINCT FROM OLD.status AND NEW.status::text IN ('cancelled','no_show'))
      OR NEW.price_cents IS DISTINCT FROM OLD.price_cents
      OR NEW.service_id IS DISTINCT FROM OLD.service_id
      OR NEW.stylist_id IS DISTINCT FROM OLD.stylist_id
      OR now_is IS DISTINCT FROM was)
     AND EXISTS (SELECT 1 FROM visit_payments p WHERE p.appointment_id = NEW.id AND p.status IN ('charging','paid','disputed')) THEN
    RAISE EXCEPTION USING ERRCODE = 'SYPAI', MESSAGE = 'This visit has been paid for, so it cannot be changed unless the payment is refunded.';
  END IF;
  RETURN NEW;
END $guard$;

DO $do$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'appointments_paid_visit' AND tgrelid = 'appointments'::regclass) THEN
    CREATE TRIGGER appointments_paid_visit BEFORE UPDATE OF status, price_cents, service_id, stylist_id, services ON appointments
      FOR EACH ROW EXECUTE FUNCTION guard_paid_visit();
  END IF;
END $do$;
