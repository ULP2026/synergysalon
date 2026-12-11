-- Pause and Stop on the time clock (RJ, 2026-12-11: "play pause stop like
-- ClickUp"). How an entry ended: 'pause' (a break, the day goes on) or
-- 'stop' (done for the day); NULL for entries from before this and for
-- ones the owner closed by hand. The same statement as
-- api/_lib/time-clock-schema.js; safe to run again.
ALTER TABLE time_entries ADD COLUMN IF NOT EXISTS ended_by text CHECK (ended_by IN ('pause', 'stop'));
