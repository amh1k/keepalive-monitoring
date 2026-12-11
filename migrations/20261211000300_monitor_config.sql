-- migrate:up
-- docs/DATABASE.md section 4.3 Monitor configuration

CREATE TABLE regions (
  code         text             PRIMARY KEY CHECK (code ~ '^[a-z]{3}$'),
  provider     text             NOT NULL DEFAULT 'aws',
  cloud_region text             NOT NULL UNIQUE,
  display_name text             NOT NULL,
  latitude     double precision NOT NULL,
  longitude    double precision NOT NULL,
  enabled      boolean          NOT NULL DEFAULT true    -- regions are disabled, never deleted
);
INSERT INTO regions (code, cloud_region, display_name, latitude, longitude) VALUES
  ('fra', 'eu-central-1',   'Frankfurt',     50.11,   8.68),
  ('iad', 'us-east-1',      'N. Virginia',   38.95, -77.45),
  ('sin', 'ap-southeast-1', 'Singapore',      1.35, 103.82);

-- The probe fleet, for the under-the-hood page. The scheduler updates a row after each batch.
CREATE TABLE probes (
  id                 text         PRIMARY KEY,            -- 'aws:eu-central-1'
  region             text         NOT NULL REFERENCES regions (code),
  version            text         NOT NULL,
  health             probe_health NOT NULL DEFAULT 'HEALTHY',
  last_batch_at      timestamptz,
  last_cold_start_at timestamptz,
  updated_at         timestamptz  NOT NULL DEFAULT now()
);

CREATE TABLE monitors (
  id                 uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            uuid         NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  type               monitor_type NOT NULL,
  name               text         NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  target             text         CHECK (length(target) <= 2048),  -- URL, host:port or host; NULL for HEARTBEAT
  method             text         NOT NULL DEFAULT 'GET' CHECK (method IN ('GET', 'HEAD', 'POST')),
  headers_enc        bytea,                                          -- AES-256-GCM
  enc_key_id         smallint,
  body               text         CHECK (octet_length(body) <= 16384),
  expect_status      jsonb        NOT NULL DEFAULT '[[200, 399]]',  -- list of inclusive [from, to] ranges
  keyword            text         CHECK (length(keyword) <= 256),
  keyword_mode       keyword_mode,
  follow_redirects   boolean      NOT NULL DEFAULT false,            -- each hop re-checked against SSRF rules
  max_latency_ms     integer      CHECK (max_latency_ms > 0),
  tls_warn_days      smallint     NOT NULL DEFAULT 14 CHECK (tls_warn_days BETWEEN 1 AND 90),
  timeout_ms         integer      NOT NULL DEFAULT 10000 CHECK (timeout_ms BETWEEN 1000 AND 30000),
  interval_s         integer      NOT NULL DEFAULT 60 CHECK (interval_s BETWEEN 30 AND 3600),
  regions            text[]       NOT NULL DEFAULT '{fra,iad,sin}',
  quorum             smallint,                                       -- NULL = majority of regions
  failure_threshold  smallint     NOT NULL DEFAULT 2 CHECK (failure_threshold BETWEEN 1 AND 10),
  recovery_threshold smallint     NOT NULL DEFAULT 2 CHECK (recovery_threshold BETWEEN 1 AND 10),
  may_sleep          boolean      NOT NULL DEFAULT false,
  is_demo            boolean      NOT NULL DEFAULT false,
  chaos_session_id   uuid,                                           -- FK added in 4.7
  tags               text[]       NOT NULL DEFAULT '{}',
  config_version     integer      NOT NULL DEFAULT 1,
  paused_at          timestamptz,
  deleted_at         timestamptz,
  created_at         timestamptz  NOT NULL DEFAULT now(),
  updated_at         timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT monitors_id_user_key   UNIQUE (id, user_id),            -- target of composite FKs
  CONSTRAINT monitors_id_type_key   UNIQUE (id, type),               -- lets heartbeats require type = HEARTBEAT
  CONSTRAINT monitors_target        CHECK ((type = 'HEARTBEAT') = (target IS NULL)),
  CONSTRAINT monitors_keyword       CHECK ((keyword IS NULL) = (keyword_mode IS NULL)
                                           AND (type <> 'KEYWORD' OR keyword IS NOT NULL)),
  CONSTRAINT monitors_regions       CHECK (CASE WHEN type = 'HEARTBEAT' THEN cardinality(regions) = 0
                                                ELSE cardinality(regions) BETWEEN 1 AND 8 END),
  CONSTRAINT monitors_quorum        CHECK (quorum IS NULL OR quorum BETWEEN 1 AND cardinality(regions)),
  CONSTRAINT monitors_expect_status CHECK (jsonb_typeof(expect_status) = 'array'),
  CONSTRAINT monitors_tags          CHECK (cardinality(tags) <= 20)
);
CREATE INDEX monitors_user_idx ON monitors (user_id, created_at) WHERE deleted_at IS NULL;

-- updated_at plus config_version: every change gets a new version, so the scheduler and evaluator
-- can ignore a ka:events:monitor message older than the config they already hold.
CREATE FUNCTION monitors_touch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at     := now();
  NEW.config_version := OLD.config_version + 1;
  RETURN NEW;
END $$;
CREATE TRIGGER monitors_touch BEFORE UPDATE ON monitors FOR EACH ROW EXECUTE FUNCTION monitors_touch();

CREATE TABLE heartbeats (
  monitor_id    uuid         PRIMARY KEY,
  monitor_type  monitor_type NOT NULL DEFAULT 'HEARTBEAT' CHECK (monitor_type = 'HEARTBEAT'),
  token_hash    bytea        NOT NULL UNIQUE,             -- sha256 of the token in /hb/<token>
  token_prefix  text         NOT NULL,
  period_s      integer      CHECK (period_s BETWEEN 60 AND 2592000),
  cron_expr     text         CHECK (length(cron_expr) <= 100),
  timezone      text         NOT NULL DEFAULT 'UTC',
  grace_s       integer      NOT NULL DEFAULT 300 CHECK (grace_s BETWEEN 0 AND 86400),
  last_ping_at  timestamptz,
  last_start_at timestamptz,                              -- /start ping, for run duration
  last_ping_ok  boolean,                                  -- false for a /fail ping
  last_run_ms   integer,                                  -- /start → ping, when both arrived
  published_ping_at timestamptz,                          -- the last ping the scheduler put on the stream
  processed_ping_at timestamptz,                          -- the last ping the evaluator committed
  FOREIGN KEY (monitor_id, monitor_type) REFERENCES monitors (id, type) ON DELETE CASCADE,
  CONSTRAINT heartbeats_schedule CHECK ((period_s IS NULL) <> (cron_expr IS NULL))
);
-- Pings recorded by the API but not yet published to the stream by the scheduler (usually empty).
CREATE INDEX heartbeats_unpublished_idx ON heartbeats (monitor_id)
  WHERE last_ping_at > coalesce(published_ping_at, '-infinity');

CREATE TABLE deploys (
  id          uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid          NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  service     text          NOT NULL CHECK (service ~ '^[A-Za-z0-9._-]{1,64}$'),
  version     text          NOT NULL CHECK (length(version) BETWEEN 1 AND 128),
  commit_sha  text          CHECK (commit_sha ~ '^[0-9a-f]{7,40}$'),
  url         text          CHECK (length(url) <= 2048),
  source      deploy_source NOT NULL DEFAULT 'WEBHOOK',
  deployed_at timestamptz   NOT NULL DEFAULT now()
);
CREATE INDEX deploys_user_service_time_idx ON deploys (user_id, service, deployed_at DESC);
ALTER TABLE deploys ADD CONSTRAINT deploys_id_user_key UNIQUE (id, user_id);   -- for same-owner links

CREATE TABLE monitor_deploy_links (
  monitor_id uuid NOT NULL REFERENCES monitors (id) ON DELETE CASCADE,
  service    text NOT NULL CHECK (service ~ '^[A-Za-z0-9._-]{1,64}$'),
  PRIMARY KEY (monitor_id, service)
);

CREATE TABLE status_pages (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  slug          text        NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$'),
  title         text        NOT NULL CHECK (length(title) BETWEEN 1 AND 100),
  custom_domain text        UNIQUE CHECK (length(custom_domain) <= 253),
  show_urls     boolean     NOT NULL DEFAULT false,
  published     boolean     NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT status_pages_id_user_key UNIQUE (id, user_id)
);
CREATE INDEX status_pages_user_idx ON status_pages (user_id);
CREATE TRIGGER status_pages_updated_at BEFORE UPDATE ON status_pages FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE status_page_monitors (
  status_page_id uuid     NOT NULL,
  monitor_id     uuid     NOT NULL,
  user_id        uuid     NOT NULL,
  display_name   text     NOT NULL CHECK (length(display_name) BETWEEN 1 AND 100),
  position       smallint NOT NULL CHECK (position >= 0),
  PRIMARY KEY (status_page_id, monitor_id),
  CONSTRAINT status_page_monitors_position UNIQUE (status_page_id, position) DEFERRABLE INITIALLY IMMEDIATE,
  FOREIGN KEY (status_page_id, user_id) REFERENCES status_pages (id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (monitor_id, user_id)     REFERENCES monitors (id, user_id)     ON DELETE CASCADE
);
CREATE INDEX status_page_monitors_monitor_idx ON status_page_monitors (monitor_id);

-- migrate:down
-- Forward-only: fix mistakes with a new migration.
