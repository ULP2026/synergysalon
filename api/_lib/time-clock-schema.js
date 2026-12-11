/**
 * The time clock (migration 075, asked for by RJ on 2026-12-11: "we need to
 * record clock in clock out", "we need just to record").
 *
 * `staff_users.time_clock` is "Uses the time clock", set by the owner or an
 * admin; only those people see the clock.
 *
 * `time_entries` is the record. `staff_user_id` has no foreign key on
 * purpose: removing somebody deletes their login, and their hours must stay
 * for payroll, so the name at clock-in is kept beside it. The partial unique
 * index is what keeps one person from having two open entries (a double tap,
 * two devices): the database refuses the second, not the code.
 *
 * `time_entry_changes` is every fix and every entry the owner added by hand:
 * who, when, before, after and why. The app never updates or deletes it.
 */
export const TIME_CLOCK_SCHEMA = [
  'ALTER TABLE staff_users ADD COLUMN IF NOT EXISTS time_clock boolean NOT NULL DEFAULT false',
  `CREATE TABLE IF NOT EXISTS time_entries (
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
)`,
  'CREATE UNIQUE INDEX IF NOT EXISTS time_entries_one_open ON time_entries (staff_user_id) WHERE ended_at IS NULL',
  'CREATE INDEX IF NOT EXISTS time_entries_week ON time_entries (tenant_id, started_at)',
  `CREATE TABLE IF NOT EXISTS time_entry_changes (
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
)`,
  'CREATE INDEX IF NOT EXISTS time_entry_changes_entry ON time_entry_changes (entry_id, at)',
  // How an entry ended (076): 'pause' is a break and the day goes on,
  // 'stop' is done for the day. NULL before Pause existed, or closed by
  // the owner. The CHECK comes with the column, so this stays safe to rerun.
  "ALTER TABLE time_entries ADD COLUMN IF NOT EXISTS ended_by text CHECK (ended_by IN ('pause', 'stop'))",
];
