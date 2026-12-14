-- migrate:up
-- docs/DATABASE.md section 4.8 Roles and permissions

CREATE ROLE ka_api       NOLOGIN;
CREATE ROLE ka_scheduler NOLOGIN;
CREATE ROLE ka_evaluator NOLOGIN;
CREATE ROLE ka_notifier  NOLOGIN;
CREATE ROLE ka_readonly  NOLOGIN;   -- Grafana and debugging

GRANT USAGE ON SCHEMA public TO ka_api, ka_scheduler, ka_evaluator, ka_notifier, ka_readonly;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO ka_readonly;

-- api
GRANT SELECT, INSERT, UPDATE, DELETE ON users, user_identities, refresh_tokens, api_tokens, monitors, heartbeats,
  notification_channels, notification_policies, status_pages, status_page_monitors, deploys,
  monitor_deploy_links, chaos_sessions TO ka_api;
GRANT SELECT ON regions, probes, monitor_state, rounds, check_results, latency_1m, latency_1h, uptime_1h,
  incident_groups, regressions, system_events, alert_deliveries, accuracy_measurements TO ka_api;
GRANT SELECT, INSERT ON incident_events, chaos_truth, outbox TO ka_api;
GRANT SELECT, UPDATE (status, acknowledged_at, acknowledged_by) ON incidents TO ka_api;
GRANT UPDATE (status, attempts, next_attempt_at, last_error) ON outbox TO ka_api;

-- scheduler
GRANT SELECT ON monitors, heartbeats, regions TO ka_scheduler;
GRANT UPDATE (published_ping_at) ON heartbeats TO ka_scheduler;
GRANT UPDATE (processed_ping_at) ON heartbeats TO ka_evaluator;
GRANT SELECT, INSERT, UPDATE ON probes TO ka_scheduler;
GRANT INSERT ON system_events TO ka_scheduler;

-- evaluator
GRANT SELECT ON monitors, heartbeats, regions, notification_channels, notification_policies, deploys,
  monitor_deploy_links, chaos_sessions, chaos_truth TO ka_evaluator;
GRANT SELECT, INSERT, UPDATE ON monitor_state, incidents, incident_groups TO ka_evaluator;
GRANT SELECT, INSERT, UPDATE ON rounds TO ka_evaluator;
GRANT SELECT, INSERT ON regressions, system_events, incident_events, outbox,
  accuracy_measurements, cagg_backfill TO ka_evaluator;
GRANT SELECT, INSERT, UPDATE (is_cold_start) ON check_results TO ka_evaluator;

-- notifier
GRANT SELECT ON notification_channels TO ka_notifier;
GRANT SELECT (id, status) ON incidents TO ka_notifier;   -- only to skip escalations after an acknowledgement
GRANT SELECT, UPDATE, DELETE ON outbox TO ka_notifier;
GRANT SELECT, INSERT ON alert_deliveries TO ka_notifier;
GRANT INSERT ON incident_events TO ka_notifier;

-- migrate:down
-- Forward-only: fix mistakes with a new migration.
