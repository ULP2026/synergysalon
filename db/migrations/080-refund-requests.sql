-- A refund asked for and waiting for the owner or an admin (RJ, 2026-12-17).
-- Why each column is as it is: api/_lib/refund-requests-schema.js, which
-- holds the same statements for ensure-schema; safe to run again.
CREATE TABLE IF NOT EXISTS refund_requests (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  appointment_id        uuid NOT NULL REFERENCES appointments(id) ON DELETE CASCADE,
  visit_payment_id      uuid REFERENCES visit_payments(id) ON DELETE CASCADE,
  fee_charge_id         uuid REFERENCES fee_charges(id) ON DELETE CASCADE,
  amount_cents          integer NOT NULL CHECK (amount_cents > 0),
  refunded_before_cents integer NOT NULL CHECK (refunded_before_cents >= 0),
  reason                text NOT NULL,
  status                text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'declined')),
  asked_by              uuid,
  asked_by_name         text,
  asked_at              timestamptz NOT NULL DEFAULT now(),
  decided_by            uuid,
  decided_by_name       text,
  decided_at            timestamptz,
  busy_until            timestamptz,
  tried                 boolean NOT NULL DEFAULT false,
  CHECK ((visit_payment_id IS NULL) <> (fee_charge_id IS NULL)));

CREATE UNIQUE INDEX IF NOT EXISTS refund_requests_one_visit
  ON refund_requests (visit_payment_id) WHERE status = 'pending' AND visit_payment_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS refund_requests_one_fee
  ON refund_requests (fee_charge_id) WHERE status = 'pending' AND fee_charge_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS refund_requests_list ON refund_requests (tenant_id, status, asked_at);

CREATE INDEX IF NOT EXISTS refund_requests_visit ON refund_requests (appointment_id);
