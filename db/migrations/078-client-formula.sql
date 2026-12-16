-- The client's color formula (Sydaria, 2026-12-15): the team's own note of
-- what was mixed for them, opened by the Formula button on the ticket and
-- shown on the profile. Never sent to the client. The same statement as
-- api/_lib/client-formula-schema.js; safe to run again.
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS formula text NOT NULL DEFAULT '';
