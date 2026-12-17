-- The salon device's own login (Luis, 2026-12-16, ClickUp 1k58pwrkan6).
--
-- Each stylist's login shows only their own book, so the device at the desk
-- gets a login that shows everyone's: role 'device' ("Salon device"). It
-- works every stylist's appointments and every client's record, and opens
-- nothing of the salon's settings, team, pay, refunds or reports
-- (isSalonDevice in auth.js, seesAllBooks in scope.js).
-- Alone in this file, as 016 and 021 are: ADD VALUE cannot run inside a
-- transaction block. Also in ensure-schema.
ALTER TYPE staff_role ADD VALUE IF NOT EXISTS 'device';
