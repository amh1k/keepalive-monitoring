-- migrate:up
-- docs/DATABASE.md sections 4.3 (heartbeats), 4.8 (the scheduler's permissions) and 5.7 (the ping statement)
ALTER TABLE heartbeats
  -- The newest failed ping that a later ping replaced before the evaluator had confirmed it.
  ADD COLUMN failed_ping_at timestamptz,
  ADD COLUMN failed_run_ms integer,
  -- The last deadline that wasn't judged because of an outage of ours and is looked at again.
  ADD COLUMN unjudged_at timestamptz;
GRANT UPDATE (unjudged_at) ON heartbeats TO ka_scheduler;

-- migrate:down
-- Forward-only: fix mistakes with a new migration.
