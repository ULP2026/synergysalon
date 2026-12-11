-- The time clock (RJ, 2026-12-11): who uses it, the entries, and every fix.
-- The same statements as api/_lib/time-clock-schema.js, which ensure-schema
-- runs; each is safe to run again.
ALTER TABLE staff_users ADD COLUMN IF NOT EXISTS time_clock boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS time_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  staff_user_id uuid NOT NULL,
  staff_name text NOT NULL,
  started_at timestamptz NOT NULL,
  ended_at timestamptz,
  source text NOT NULL DEFAULT 'clock' CHECK (source IN ('clock', 'owner')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ended_at IS NULL OR ended_at > started_at)
);

CREATE UNIQUE INDEX IF NOT EXISTS time_entries_one_open ON time_entries (staff_user_id) WHERE ended_at IS NULL;

CREATE INDEX IF NOT EXISTS time_entries_week ON time_entries (tenant_id, started_at);

CREATE TABLE IF NOT EXISTS time_entry_changes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  entry_id uuid NOT NULL,
  changed_by uuid,
  changed_by_name text,
  at timestamptz NOT NULL DEFAULT now(),
  old_start timestamptz,
  old_end timestamptz,
  new_start timestamptz NOT NULL,
  new_end timestamptz,
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 300)
);

CREATE INDEX IF NOT EXISTS time_entry_changes_entry ON time_entry_changes (entry_id, at);
