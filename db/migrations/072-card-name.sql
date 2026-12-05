-- The name on a client's saved card, shown on their profile's Payments card
-- (2026-12-05). Read from Stripe the first time the profile shows the card,
-- and '' when the card has none, so Stripe is asked only once.
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS card_name text;
