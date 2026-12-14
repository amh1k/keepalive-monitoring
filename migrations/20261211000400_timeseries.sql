-- migrate:up
-- docs/DATABASE.md section 4.4 Evaluation and time series

-- Live state per monitor. Verdict, counters and region chips are written on every closed round
-- (in the same transaction as the round); the latency models are snapshotted every minute.
CREATE TABLE monitor_state (
  monitor_id       uuid        PRIMARY KEY REFERENCES monitors (id) ON DELETE CASCADE,
  verdict          verdict     NOT NULL DEFAULT 'UNKNOWN',
  verdict_since    timestamptz NOT NULL DEFAULT now(),
  consecutive_down integer     NOT NULL DEFAULT 0 CHECK (consecutive_down >= 0),
  consecutive_up   integer     NOT NULL DEFAULT 0 CHECK (consecutive_up >= 0),
  last_round_at    timestamptz,                          -- scheduled_at of the last closed round
  region_status    jsonb       NOT NULL DEFAULT '{}',    -- {"fra": {"ok": true, "ms": 182}, ...}
  tls_not_after    timestamptz,
  tls_issuer       text,
  ewma             jsonb       NOT NULL DEFAULT '{}',    -- per region: mean, var, n
  cusum            jsonb       NOT NULL DEFAULT '{}',    -- per region: mu, sigma, S
  models_saved_at  timestamptz,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT monitor_state_counters CHECK (consecutive_down = 0 OR consecutive_up = 0)
) WITH (fillfactor = 70);   -- leave room on each page so the frequent updates stay HOT (no index churn)

-- One row per round. Inserted as OPEN with the round's first vote (so a failover can always rebuild
-- and close it), then completed when the round closes.
CREATE TABLE rounds (
  scheduled_at     timestamptz        NOT NULL,
  monitor_id       uuid               NOT NULL,
  expected_regions text[]             NOT NULL,           -- regions asked
  quorum           smallint           NOT NULL,
  dispatched_at    timestamptz,                           -- NULL for heartbeat rounds
  deadline_at      timestamptz        NOT NULL,           -- the same in every region
  verdict          verdict,                               -- NULL while open
  reporting        smallint,                              -- eligible votes (on time, healthy probe)
  failures         smallint,
  closed_at        timestamptz,                           -- NULL while open
  close_reason     round_close_reason,
  CONSTRAINT rounds_key    UNIQUE (monitor_id, scheduled_at),
  CONSTRAINT rounds_closed CHECK ((closed_at IS NULL) = (verdict IS NULL)
                                  AND (closed_at IS NULL) = (close_reason IS NULL)
                                  AND (closed_at IS NULL) = (reporting IS NULL)
                                  AND (closed_at IS NULL) = (failures IS NULL)),
  CONSTRAINT rounds_counts CHECK (failures <= reporting AND reporting <= cardinality(expected_regions))
);
SELECT create_hypertable('rounds', by_range('scheduled_at', INTERVAL '1 day'));
-- Open rounds: the failover rebuild reads exactly these (normally a few hundred rows at most).
CREATE INDEX rounds_open_idx ON rounds (monitor_id, scheduled_at) WHERE closed_at IS NULL;

-- One row per region per round (and one per heartbeat ping or missed deadline, region 'hb').
CREATE TABLE check_results (
  scheduled_at    timestamptz   NOT NULL,                 -- the round's scheduled time: identical for retries
  monitor_id      uuid          NOT NULL,
  region          text          NOT NULL,                 -- 'fra' | 'iad' | 'sin' | 'hb'
  source          result_source NOT NULL,
  probe_id        text          NOT NULL,                 -- 'aws:eu-central-1', 'api', 'scheduler'
  probe_version   text,
  started_at      timestamptz   NOT NULL,                 -- when the probe started the check
  received_at     timestamptz   NOT NULL,                 -- when the scheduler got the response
  ok              boolean       NOT NULL,
  status_code     smallint,
  error_class     text,
  error_detail    text          CHECK (length(error_detail) <= 512),
  dns_ms          integer,
  connect_ms      integer,
  tls_ms          integer,
  ttfb_ms         integer,
  total_ms        integer,                                -- heartbeats: run duration (/start → ping)
  resolved_ip     inet,
  tls_not_after   timestamptz,
  late            boolean       NOT NULL DEFAULT false,   -- received after the round's deadline
  probe_unhealthy boolean       NOT NULL DEFAULT false,   -- batch failed its canary checks
  is_anomaly      boolean       NOT NULL DEFAULT false,
  is_cold_start   boolean       NOT NULL DEFAULT false,
  -- Timescale requires the partitioning column in every unique index. scheduled_at is fixed per
  -- round, so this is effectively unique per (monitor, round, region): a retried batch maps to the same row.
  CONSTRAINT check_results_key   UNIQUE (monitor_id, scheduled_at, region),
  CONSTRAINT check_results_error CHECK (ok OR error_class IS NOT NULL)
);
SELECT create_hypertable('check_results', by_range('scheduled_at', INTERVAL '1 day'));

-- Columnar compression after 3 days, grouped by monitor. The unique key's columns are all in
-- segmentby/orderby, which keeps the key enforceable on compressed chunks.
ALTER TABLE check_results SET (
  timescaledb.compress,
  timescaledb.compress_segmentby = 'monitor_id',
  timescaledb.compress_orderby   = 'scheduled_at DESC, region'
);
ALTER TABLE rounds SET (
  timescaledb.compress,
  timescaledb.compress_segmentby = 'monitor_id',
  timescaledb.compress_orderby   = 'scheduled_at DESC'
);
SELECT add_compression_policy('check_results', compress_after => INTERVAL '3 days');
SELECT add_compression_policy('rounds',        compress_after => INTERVAL '3 days');
SELECT add_retention_policy('check_results', drop_after => INTERVAL '30 days');
SELECT add_retention_policy('rounds',        drop_after => INTERVAL '30 days');

-- Latency per minute, per monitor and region. Only real probe checks that succeeded.
CREATE MATERIALIZED VIEW latency_1m WITH (timescaledb.continuous) AS
SELECT time_bucket(INTERVAL '1 minute', scheduled_at) AS bucket,
       monitor_id,
       region,
       count(*)                       AS checks,
       count(*) FILTER (WHERE ok)     AS ok_checks,
       percentile_agg(total_ms)       AS latency           -- UddSketch: p50/p95/p99, mergeable
FROM check_results
WHERE source = 'PROBE' AND ok AND total_ms IS NOT NULL
GROUP BY time_bucket(INTERVAL '1 minute', scheduled_at), monitor_id, region
WITH NO DATA;

-- Hourly roll-up built from the per-minute one (a hierarchical continuous aggregate).
CREATE MATERIALIZED VIEW latency_1h WITH (timescaledb.continuous) AS
SELECT time_bucket(INTERVAL '1 hour', bucket) AS bucket,
       monitor_id,
       region,
       sum(checks)     AS checks,
       sum(ok_checks)  AS ok_checks,
       rollup(latency) AS latency
FROM latency_1m
GROUP BY time_bucket(INTERVAL '1 hour', bucket), monitor_id, region
WITH NO DATA;

-- Uptime comes from round verdicts, not from individual checks: under quorum, one failing
-- region does not make the monitor down.
CREATE MATERIALIZED VIEW uptime_1h WITH (timescaledb.continuous, timescaledb.materialized_only = false) AS
SELECT time_bucket(INTERVAL '1 hour', scheduled_at) AS bucket,
       monitor_id,
       count(*) FILTER (WHERE verdict = 'UP')       AS up,
       count(*) FILTER (WHERE verdict = 'DEGRADED') AS degraded,
       count(*) FILTER (WHERE verdict = 'DOWN')     AS down,
       count(*) FILTER (WHERE verdict = 'UNKNOWN')  AS unknown
FROM rounds
GROUP BY time_bucket(INTERVAL '1 hour', scheduled_at), monitor_id
WITH NO DATA;

-- Refresh windows reach back a day, which covers normal backlogs (the scheduler stops appending after 12 hours,
-- spec section 7.3). Only invalidated buckets are recomputed, so a wide window stays cheap. Rows older than the
-- window (an evaluator that was down for days) are handled by the backfill below.
SELECT add_continuous_aggregate_policy('latency_1m', start_offset => INTERVAL '1 day',
       end_offset => INTERVAL '1 minute', schedule_interval => INTERVAL '1 minute');
SELECT add_continuous_aggregate_policy('latency_1h', start_offset => INTERVAL '3 days',
       end_offset => INTERVAL '1 hour', schedule_interval => INTERVAL '15 minutes');
SELECT add_continuous_aggregate_policy('uptime_1h', start_offset => INTERVAL '3 days',
       end_offset => INTERVAL '1 hour', schedule_interval => INTERVAL '5 minutes');
-- Backfill for results older than the refresh windows. The evaluator records the time range of any batch
-- whose rows are more than 20 hours old; a job refreshes those ranges in every roll-up, oldest level first.
CREATE TABLE cagg_backfill (
  id        bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  from_at   timestamptz NOT NULL,
  to_at     timestamptz NOT NULL,
  CONSTRAINT cagg_backfill_range CHECK (from_at < to_at)
);

CREATE PROCEDURE ka_cagg_backfill(job_id integer, config jsonb)
LANGUAGE plpgsql AS $$
DECLARE f timestamptz; t timestamptz; ids bigint[];
BEGIN
  -- the ids read, not max(id): ids are handed out at insert, so a lower id can commit after this
  SELECT date_trunc('hour', min(from_at)), date_trunc('hour', max(to_at)) + INTERVAL '1 hour', array_agg(id)
  INTO f, t, ids FROM cagg_backfill;
  IF ids IS NULL THEN RETURN; END IF;
  -- whole hours, so the hourly roll-ups see complete buckets; finest level first
  CALL refresh_continuous_aggregate('latency_1m', f, t);
  CALL refresh_continuous_aggregate('latency_1h', f, t);
  CALL refresh_continuous_aggregate('uptime_1h',  f, t);
  DELETE FROM cagg_backfill WHERE id = ANY (ids);   -- ranges queued meanwhile wait for the next run
END $$;
SELECT add_job('ka_cagg_backfill', INTERVAL '5 minutes');

SELECT add_retention_policy('latency_1m', drop_after => INTERVAL '30 days');
SELECT add_retention_policy('latency_1h', drop_after => INTERVAL '1 year');
SELECT add_retention_policy('uptime_1h',  drop_after => INTERVAL '1 year');

-- migrate:down
-- Forward-only: fix mistakes with a new migration.
