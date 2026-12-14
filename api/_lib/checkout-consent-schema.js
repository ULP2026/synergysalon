/**
 * What the client agreed to when a saved card paid for their visit (item 3,
 * ClickUp 1k58pwrfa1g, 2026-12-14). A card in the app was saved under the
 * no-show fee wording, so paying for a service with it needs the client's
 * own yes, kept on the payment it allowed: how they gave it ('signature' on
 * the desk's screen; 'link' is kept for the bank-asks link of part 2), the
 * exact words, the amount, the time and, for a signature, the picture.
 *
 * And the link a client approves on their own phone when their bank asks
 * them to confirm (3-D Secure): `pay_links`, one per link the desk sent,
 * good for thirty minutes. Nothing is charged until the client taps
 * Approve, which makes the payment (its request id is the link's id, so a
 * second tap is the same payment) and records the tap as their consent.
 * Migration 077 is the same statements; safe to run again.
 */
export const CHECKOUT_CONSENT_SCHEMA = [
  `ALTER TABLE visit_payments ADD COLUMN IF NOT EXISTS consent_via text CHECK (consent_via IN ('signature', 'link'))`,
  'ALTER TABLE visit_payments ADD COLUMN IF NOT EXISTS consent_text text',
  'ALTER TABLE visit_payments ADD COLUMN IF NOT EXISTS consent_signature text',
  'ALTER TABLE visit_payments ADD COLUMN IF NOT EXISTS consent_cents integer',
  'ALTER TABLE visit_payments ADD COLUMN IF NOT EXISTS consent_at timestamptz',
  `CREATE TABLE IF NOT EXISTS pay_links (
     id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
     appointment_id uuid NOT NULL REFERENCES appointments(id) ON DELETE CASCADE,
     card           text NOT NULL CHECK (card IN ('visit', 'client', 'upcoming')),
     last4          text NOT NULL,
     tip_cents      integer NOT NULL CHECK (tip_cents >= 0),
     total_cents    integer NOT NULL CHECK (total_cents > 0),
     sent_by        uuid,
     sent_by_name   text,
     sent_to        text,
     expires_at     timestamptz NOT NULL,
     cancelled_at   timestamptz,
     payment_id     uuid REFERENCES visit_payments(id),
     created_at     timestamptz NOT NULL DEFAULT now())`,
  'CREATE INDEX IF NOT EXISTS pay_links_visit ON pay_links (appointment_id, created_at)',
];
