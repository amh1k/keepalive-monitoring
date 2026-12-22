-- migrate:up
-- docs/DATABASE.md sections 4.3 (heartbeats) and 4.8 (the scheduler's permissions)
ALTER TABLE heartbeats
  -- Misses are counted from the later of the last ping and this: set on resume and on a schedule change.
  ADD COLUMN armed_at timestamptz NOT NULL DEFAULT now(),
  -- Written by the scheduler, the only place that understands cron expressions.
  ADD COLUMN next_due_at timestamptz,
  ADD COLUMN schedule_error text CHECK (length(schedule_error) <= 200);
GRANT UPDATE (next_due_at, schedule_error) ON heartbeats TO ka_scheduler;

-- migrate:down
-- Forward-only: fix mistakes with a new migration.
