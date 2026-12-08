-- Owner view or Stylist view (2026-12-08, Luis: one login for Dina, who is
-- the owner and a stylist, with a switch between the two). Kept on the login
-- so her phone and computer match (Chief's ruling). NULL is Owner view, the
-- start; 'stylist' narrows an owner to her own chair as a stylist sees it
-- (scope.js, seesAll). It never widens anybody.
ALTER TABLE staff_users ADD COLUMN IF NOT EXISTS view_mode text CHECK (view_mode IN ('owner', 'stylist'));
