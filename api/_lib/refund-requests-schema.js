/**
 * A refund asked for and waiting for the owner or an admin (RJ, 2026-12-17:
 * "when stylist or who ever click refund it needs to go 1st or review to
 * Fees to review"). One row an ask: which payment (a ticket's, or a no-show
 * fee's), how much, why, who asked, and what came of it.
 *
 *   refunded_before_cents  what had been refunded when the amount was chosen.
 *                          The refund is made against exactly that figure,
 *                          so approving twice can never refund twice.
 *   busy_until             an Approve is running until then.
 *   tried                  an Approve reached Stripe and its answer was lost:
 *                          not known yet, so it cannot be declined.
 *
 * One waiting request a payment (the partial unique indexes). The people are
 * kept by name as well: a login can be removed, the record stays.
 * Migration 080 is the same statements; safe to run again.
 */
export const REFUND_REQUESTS_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS refund_requests (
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
     CHECK ((visit_payment_id IS NULL) <> (fee_charge_id IS NULL)))`,
  `CREATE UNIQUE INDEX IF NOT EXISTS refund_requests_one_visit
     ON refund_requests (visit_payment_id) WHERE status = 'pending' AND visit_payment_id IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS refund_requests_one_fee
     ON refund_requests (fee_charge_id) WHERE status = 'pending' AND fee_charge_id IS NOT NULL`,
  'CREATE INDEX IF NOT EXISTS refund_requests_list ON refund_requests (tenant_id, status, asked_at)',
  'CREATE INDEX IF NOT EXISTS refund_requests_visit ON refund_requests (appointment_id)',
];
