-- Starting prices for clients (Luis, 2026-11-19 and 2026-12-01, ClickUp
-- 1k58pwrdan3). Whether a salon shows them at all is its owner's switch
-- (Settings, Salon), off until they turn it on. The prices themselves are
-- not here: they are worked out from each stylist's Services & pricing
-- (api/_lib/starting-price.js).
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS show_prices boolean NOT NULL DEFAULT false;

-- What one price is for: the visit, or an hour of it. Corrective Color at
-- Synergy is by the hour (the salon's own words), set once, with the column,
-- so running this again never undoes what the owner chooses afterwards.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_attribute
                  WHERE attrelid = 'services'::regclass AND attname = 'price_unit' AND NOT attisdropped) THEN
    ALTER TABLE services ADD COLUMN price_unit text NOT NULL DEFAULT 'visit' CHECK (price_unit IN ('visit', 'hour'));
    UPDATE services SET price_unit = 'hour'
     WHERE slug = 'corrective-color' AND tenant_id = (SELECT id FROM tenants WHERE slug = 'synergy');
  END IF;
END $$;
