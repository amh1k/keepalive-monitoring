-- migrate:up
-- docs/DATABASE.md section 4.1 Extensions, helpers and types

CREATE EXTENSION IF NOT EXISTS timescaledb;
CREATE EXTENSION IF NOT EXISTS timescaledb_toolkit;   -- percentile_agg, rollup, approx_percentile

-- Keeps updated_at honest without relying on every code path to set it.
CREATE FUNCTION set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $$;

CREATE TYPE monitor_type        AS ENUM ('HTTP', 'KEYWORD', 'TCP', 'HEARTBEAT', 'TLS');
CREATE TYPE keyword_mode        AS ENUM ('CONTAINS', 'NOT_CONTAINS');
CREATE TYPE verdict             AS ENUM ('UP', 'DEGRADED', 'DOWN', 'UNKNOWN');
CREATE TYPE round_close_reason  AS ENUM ('ALL_REPORTED', 'DEADLINE');
CREATE TYPE result_source       AS ENUM ('PROBE', 'HEARTBEAT_PING', 'HEARTBEAT_MISSED', 'PROBE_UNAVAILABLE');
CREATE TYPE probe_health        AS ENUM ('HEALTHY', 'UNHEALTHY');
CREATE TYPE incident_status     AS ENUM ('OPEN', 'ACKNOWLEDGED', 'RESOLVED');
CREATE TYPE incident_event_kind AS ENUM ('OPENED', 'REGIONS_CHANGED', 'ALERT_QUEUED', 'ALERT_DELIVERED',
                                         'ALERT_FAILED', 'ACKNOWLEDGED', 'NOTE', 'STATUS_UPDATE',
                                         'DEPLOY_DETECTED', 'GROUPED', 'RESOLVED');
CREATE TYPE channel_type        AS ENUM ('DISCORD', 'SLACK', 'EMAIL', 'WEBHOOK', 'TELEGRAM');
CREATE TYPE notify_event        AS ENUM ('DOWN', 'RECOVERED', 'DEGRADED', 'ANOMALY', 'REGRESSION',
                                         'CERT_EXPIRY', 'TEST');
CREATE TYPE outbox_status       AS ENUM ('PENDING', 'SENDING', 'DELIVERED', 'FAILED');
CREATE TYPE deploy_source       AS ENUM ('WEBHOOK', 'GITHUB', 'DEMO');
CREATE TYPE accuracy_kind       AS ENUM ('DETECTION', 'FALSE_ALERT', 'MISSED_OUTAGE', 'RECOVERY');

-- migrate:down
-- Forward-only: fix mistakes with a new migration.
