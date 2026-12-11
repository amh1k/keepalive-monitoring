-- migrate:up
-- docs/DATABASE.md section 4.7 Demo and accuracy

-- One chaos-target instance per guest session. The current mode lives in Redis (ka:chaos:<id>);
-- Postgres keeps the history of modes, which is the ground truth for the accuracy meter.
CREATE TABLE chaos_sessions (
  id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),   -- also the /t/<id> path on the target
  user_id    uuid        REFERENCES users (id) ON DELETE SET NULL, -- outlives the guest: needed for measurements
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);

ALTER TABLE monitors ADD CONSTRAINT monitors_chaos_session_fk
  FOREIGN KEY (chaos_session_id) REFERENCES chaos_sessions (id) ON DELETE SET NULL;

CREATE TABLE chaos_truth (
  session_id uuid        NOT NULL REFERENCES chaos_sessions (id) ON DELETE CASCADE,
  at         timestamptz NOT NULL DEFAULT now(),
  mode       text        NOT NULL CHECK (mode ~ '^(healthy|down_all|down_region:[a-z]{3}|slow:[0-9]{1,5}|flaky:[0-9]{1,3}|sleepy|tls_expired)$'),
  PRIMARY KEY (session_id, at)
);

-- Written by the accuracy job (evaluator leader, every minute). No foreign keys: the numbers on the
-- public page cover 30 days, much longer than a guest and its incidents live.
CREATE TABLE accuracy_measurements (
  id          bigint        GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind        accuracy_kind NOT NULL,
  session_id  uuid          NOT NULL,
  monitor_id  uuid          NOT NULL,
  truth_at    timestamptz   NOT NULL,                     -- when the mode changed
  observed_at timestamptz,                                -- when Keepalive reacted; NULL for MISSED_OUTAGE
  delay_ms    integer       GENERATED ALWAYS AS
                ((extract(epoch FROM (observed_at - truth_at)) * 1000)::integer) STORED,
  incident_id uuid,
  measured_at timestamptz   NOT NULL DEFAULT now(),
  CONSTRAINT accuracy_measurements_key UNIQUE NULLS NOT DISTINCT (kind, monitor_id, truth_at, incident_id)
);
CREATE INDEX accuracy_measurements_measured_idx ON accuracy_measurements (measured_at);

-- migrate:down
-- Forward-only: fix mistakes with a new migration.
