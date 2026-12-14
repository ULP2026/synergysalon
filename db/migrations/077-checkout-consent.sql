-- What the client agreed to when a saved card paid for their visit (item 3,
-- 2026-12-14): how (a signature on the desk's screen, or the bank-asks
-- link), the words, the amount, the time and the signature. The same
-- statements as api/_lib/checkout-consent-schema.js; safe to run again.
ALTER TABLE visit_payments ADD COLUMN IF NOT EXISTS consent_via text CHECK (consent_via IN ('signature', 'link'));
ALTER TABLE visit_payments ADD COLUMN IF NOT EXISTS consent_text text;
ALTER TABLE visit_payments ADD COLUMN IF NOT EXISTS consent_signature text;
ALTER TABLE visit_payments ADD COLUMN IF NOT EXISTS consent_cents integer;
ALTER TABLE visit_payments ADD COLUMN IF NOT EXISTS consent_at timestamptz;

-- The link a client approves on their own phone when their bank asks them to
-- confirm (3-D Secure): one per link sent, good for thirty minutes.
CREATE TABLE IF NOT EXISTS pay_links (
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
     created_at     timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS pay_links_visit ON pay_links (appointment_id, created_at);
