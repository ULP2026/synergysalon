/**
 * The client's color formula (Sydaria, 2026-12-15: "add a formula button to
 * access note of client formula"): what the team mixed for them, kept apart
 * from their notes so it is found at once in the chair. The team's only:
 * no email, text or client page reads it. Migration 078 is the same
 * statement; safe to run again.
 */
export const CLIENT_FORMULA_SCHEMA = [
  "ALTER TABLE contacts ADD COLUMN IF NOT EXISTS formula text NOT NULL DEFAULT ''",
];
