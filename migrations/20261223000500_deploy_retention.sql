-- migrate:up
-- docs/DATABASE.md section 6 Retention and housekeeping: deploys are kept for 180 days.
-- The job added in 20261211000900 calls this procedure by name, so it runs the new version.

CREATE OR REPLACE PROCEDURE ka_housekeeping(job_id integer, config jsonb)
LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM users                 WHERE is_guest AND guest_expires_at < now();
  DELETE FROM monitors              WHERE deleted_at < now() - INTERVAL '30 days';
  DELETE FROM refresh_tokens        WHERE expires_at < now() - INTERVAL '1 day';
  DELETE FROM outbox                WHERE status = 'DELIVERED' AND delivered_at < now() - INTERVAL '7 days';
  DELETE FROM alert_deliveries      WHERE at < now() - INTERVAL '90 days';
  DELETE FROM incidents             WHERE status = 'RESOLVED' AND resolved_at < now() - INTERVAL '1 year';
  DELETE FROM regressions           WHERE detected_at < now() - INTERVAL '1 year';
  DELETE FROM chaos_sessions        WHERE expires_at < now() - INTERVAL '30 days';
  DELETE FROM system_events         WHERE at < now() - INTERVAL '90 days';
  DELETE FROM accuracy_measurements WHERE measured_at < now() - INTERVAL '90 days';
  DELETE FROM deploys               WHERE deployed_at < now() - INTERVAL '180 days';
END $$;

-- migrate:down
-- Forward-only: fix mistakes with a new migration.
