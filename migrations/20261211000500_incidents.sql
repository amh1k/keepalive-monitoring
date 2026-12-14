-- migrate:up
-- docs/DATABASE.md section 4.5 Incidents and latency events

CREATE TABLE incident_groups (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  opened_at     timestamptz NOT NULL DEFAULT now(),
  closed_at     timestamptz,
  cause_summary text,                                     -- "All resolve to ASN 13335 (Cloudflare) ..."
  features      jsonb       NOT NULL DEFAULT '{}'         -- shared IP, /24, ASN, NS, error class, deploy
);
CREATE INDEX incident_groups_open_idx ON incident_groups (user_id, opened_at DESC) WHERE closed_at IS NULL;
ALTER TABLE incident_groups ADD CONSTRAINT incident_groups_id_user_key UNIQUE (id, user_id);

CREATE TABLE incidents (
  id                  uuid            PRIMARY KEY DEFAULT gen_random_uuid(),
  monitor_id          uuid            NOT NULL,
  user_id             uuid            NOT NULL,
  group_id            uuid,
  status              incident_status NOT NULL DEFAULT 'OPEN',
  first_failure_at    timestamptz     NOT NULL,           -- time to detect = opened_at - first_failure_at
  opened_at           timestamptz     NOT NULL DEFAULT now(),
  acknowledged_at     timestamptz,
  acknowledged_by     uuid            REFERENCES users (id) ON DELETE SET NULL,
  resolved_at         timestamptz,
  error_class         text,
  failing_regions     text[]          NOT NULL DEFAULT '{}',
  summary             text            CHECK (length(summary) <= 2000),   -- plain-English diagnosis
  suspected_deploy_id uuid,
  notify_count        integer         NOT NULL DEFAULT 0, -- occurrence counter in outbox keys
  last_notified_at    timestamptz,
  FOREIGN KEY (monitor_id, user_id) REFERENCES monitors (id, user_id) ON DELETE CASCADE,
  -- Same-owner links: the group and the suspected deploy must belong to the incident's user.
  -- A NULL link isn't checked; deleting the target clears only the link column (PostgreSQL 15+).
  FOREIGN KEY (group_id, user_id)            REFERENCES incident_groups (id, user_id) ON DELETE SET NULL (group_id),
  FOREIGN KEY (suspected_deploy_id, user_id) REFERENCES deploys (id, user_id)         ON DELETE SET NULL (suspected_deploy_id),
  CONSTRAINT incidents_id_user_key  UNIQUE (id, user_id),
  CONSTRAINT incidents_resolved     CHECK ((status = 'RESOLVED') = (resolved_at IS NOT NULL)),
  CONSTRAINT incidents_acknowledged CHECK (status <> 'ACKNOWLEDGED' OR acknowledged_at IS NOT NULL),
  CONSTRAINT incidents_time_order   CHECK (first_failure_at <= opened_at
                                           AND (resolved_at IS NULL OR resolved_at >= opened_at))
);
-- The guarantee that matters most: never two unresolved incidents for one monitor.
CREATE UNIQUE INDEX incidents_one_open_per_monitor ON incidents (monitor_id) WHERE status <> 'RESOLVED';
CREATE INDEX incidents_monitor_time_idx ON incidents (monitor_id, opened_at DESC);
CREATE INDEX incidents_user_open_idx    ON incidents (user_id, opened_at DESC) WHERE status <> 'RESOLVED';

-- Append-only timeline. No service role has UPDATE or DELETE on it (section 4.8).
CREATE TABLE incident_events (
  id            bigint              GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  incident_id   uuid                NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
  at            timestamptz         NOT NULL DEFAULT now(),
  kind          incident_event_kind NOT NULL,
  actor_user_id uuid                REFERENCES users (id) ON DELETE SET NULL,   -- NULL = the system
  is_public     boolean             NOT NULL DEFAULT false,                     -- shown on status pages
  data          jsonb               NOT NULL DEFAULT '{}'
);
CREATE INDEX incident_events_incident_idx ON incident_events (incident_id, at);

-- Sustained latency shifts found by CUSUM (the bands on the chart).
CREATE TABLE regressions (
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  monitor_id     uuid        NOT NULL,
  user_id        uuid        NOT NULL,
  region         text        NOT NULL,
  changepoint_at timestamptz NOT NULL,                    -- where the CUSUM sum was last 0
  detected_at    timestamptz NOT NULL DEFAULT now(),
  before_ms      integer     NOT NULL,
  after_ms       integer     NOT NULL,
  deploy_id      uuid,
  FOREIGN KEY (monitor_id, user_id) REFERENCES monitors (id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (deploy_id, user_id)  REFERENCES deploys (id, user_id)  ON DELETE SET NULL (deploy_id),
  CONSTRAINT regressions_key UNIQUE (monitor_id, region, changepoint_at)  -- a failover can't record it twice
);
CREATE INDEX regressions_detected_idx ON regressions (detected_at);

-- Problems with our own fleet, not with user targets (spec 8.4: region-wide network issues).
CREATE TABLE system_events (
  id     bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at     timestamptz NOT NULL DEFAULT now(),
  kind   text        NOT NULL CHECK (kind IN ('REGION_NETWORK_ISSUE', 'PROBE_UNHEALTHY', 'PROBE_UNAVAILABLE')),
  region text        REFERENCES regions (code),
  data   jsonb       NOT NULL DEFAULT '{}'
);
CREATE INDEX system_events_at_idx ON system_events (at DESC);

-- migrate:down
-- Forward-only: fix mistakes with a new migration.
