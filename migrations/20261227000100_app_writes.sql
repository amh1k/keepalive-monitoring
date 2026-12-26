-- migrate:up
-- docs/DATABASE.md sections 4.2 (connected apps), 4.3 (set_by_app), 4.6 (account mail), 4.8 and 6. Additive: the version
-- before this one keeps working, and finds no 'read' in the scopes of a connection whose limits it doesn't know.

-- All locks at once or none. Taken one after another they deadlock with whoever takes them in another order (the cleanup
-- job starts with monitors, an alert's outbox row checks its user), and everybody else queues behind the one waited for.
-- After 30 seconds nothing has changed: run the deploy again.
DO $$
BEGIN
  FOR i IN 1..300 LOOP
    BEGIN
      LOCK TABLE users, monitors, heartbeats, oauth_codes, oauth_grants, outbox IN ACCESS EXCLUSIVE MODE NOWAIT;
      RETURN;
    EXCEPTION WHEN lock_not_available THEN
      PERFORM pg_sleep(0.1);
    END;
  END LOOP;
  RAISE EXCEPTION 'the tables stayed busy for 30 seconds' USING ERRCODE = 'lock_not_available';
END $$;

-- What the user allowed. NULL monitor_ids: all monitors, later ones too. app_host: where a registered app's answer goes.
ALTER TABLE oauth_grants
  ADD COLUMN access      text   NOT NULL DEFAULT 'read' CHECK (access IN ('read', 'write')),
  ADD COLUMN monitor_ids uuid[] CHECK (cardinality(monitor_ids) BETWEEN 1 AND 50 AND array_position(monitor_ids, NULL) IS NULL),
  ADD COLUMN app_host    text   CHECK (length(app_host) <= 300),
  ADD CONSTRAINT oauth_grants_limits CHECK (
    CASE WHEN access = 'read' AND monitor_ids IS NULL THEN scopes = '{read}' ELSE scopes = '{limited}' END);
ALTER TABLE oauth_codes
  ADD COLUMN access      text   NOT NULL DEFAULT 'read' CHECK (access IN ('read', 'write')),
  ADD COLUMN monitor_ids uuid[] CHECK (cardinality(monitor_ids) BETWEEN 1 AND 50 AND array_position(monitor_ids, NULL) IS NULL),
  ADD COLUMN app_host    text   CHECK (length(app_host) <= 300),
  ADD CONSTRAINT oauth_codes_limits CHECK (
    CASE WHEN access = 'read' AND monitor_ids IS NULL THEN scopes = '{read}' ELSE scopes = '{limited}' END);

-- Which settings an app wrote last: {"<column>": "<id of the change>"}. Whoever changes the column otherwise removes the mark.
ALTER TABLE monitors   ADD COLUMN set_by_app jsonb NOT NULL DEFAULT '{}';
ALTER TABLE heartbeats ADD COLUMN set_by_app jsonb NOT NULL DEFAULT '{}';

CREATE FUNCTION drop_app_marks() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  k   text;
  old_row jsonb := to_jsonb(OLD);
  new_row jsonb := to_jsonb(NEW);
BEGIN
  FOR k IN SELECT jsonb_object_keys(OLD.set_by_app) LOOP
    IF new_row -> k IS DISTINCT FROM old_row -> k AND NEW.set_by_app -> k IS NOT DISTINCT FROM OLD.set_by_app -> k THEN
      NEW.set_by_app := NEW.set_by_app - k;
    END IF;
  END LOOP;
  RETURN NEW;
END $$;
CREATE TRIGGER monitors_app_marks BEFORE UPDATE ON monitors
  FOR EACH ROW WHEN (OLD.set_by_app <> '{}') EXECUTE FUNCTION drop_app_marks();
CREATE TRIGGER heartbeats_app_marks BEFORE UPDATE ON heartbeats
  FOR EACH ROW WHEN (OLD.set_by_app <> '{}') EXECUTE FUNCTION drop_app_marks();

-- What apps changed. Written in the transaction of the change.
CREATE TABLE monitor_changes (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  monitor_id  uuid        NOT NULL,
  grant_id    uuid        NOT NULL,                       -- no foreign key: the list outlives the connection
  app_name    text        NOT NULL,                       -- what the app calls itself
  app_host    text,                                       -- of its document; NULL: it only registered
  kind        text        NOT NULL CHECK (kind IN ('CREATED', 'UPDATED', 'PAUSED', 'RESUMED', 'ACKNOWLEDGED')),
  incident_id uuid,
  changes     jsonb       NOT NULL,                       -- {"intervalS": {"from": 60, "to": 300, "by": earlier change or null}}
  sealed      bytea,                                      -- AES-256-GCM: the full old address, when the list shows it cut
  sealed_key  smallint,
  risky       boolean     NOT NULL,                       -- can hide an outage: mailed
  at          timestamptz NOT NULL DEFAULT clock_timestamp(),
  undone_at   timestamptz,
  FOREIGN KEY (monitor_id, user_id) REFERENCES monitors (id, user_id) ON DELETE CASCADE,
  CONSTRAINT monitor_changes_sealed CHECK ((sealed IS NULL) = (sealed_key IS NULL))
);
CREATE INDEX monitor_changes_user_idx    ON monitor_changes (user_id, at DESC, id DESC);
CREATE INDEX monitor_changes_monitor_idx ON monitor_changes (monitor_id);
CREATE INDEX monitor_changes_at_idx      ON monitor_changes (at);
ALTER TABLE users ADD COLUMN app_changes_seen_at timestamptz;

-- Every try of an app to change something, for the limit. Kept a day.
CREATE TABLE app_writes (
  id       bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id  uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  grant_id uuid        NOT NULL,
  at       timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX app_writes_user_idx ON app_writes (user_id, at);
CREATE INDEX app_writes_at_idx   ON app_writes (at);

-- Counts one try. One call, so that parallel requests queue at the user's row and each statement below sees what the one
-- before committed. result: ok, gone (no write access any more), grant_limit or user_limit, with the time a place is free
-- (of the later one when both are full).
CREATE FUNCTION reserve_app_write(p_user uuid, p_grant uuid, per_grant integer, per_user integer)
RETURNS TABLE (result text, free_at timestamptz) LANGUAGE plpgsql SET lock_timeout = '5s' AS $$
DECLARE
  since timestamptz;
BEGIN
  PERFORM 1 FROM users WHERE id = p_user FOR NO KEY UPDATE;
  PERFORM 1 FROM oauth_grants g
    WHERE g.id = p_grant AND g.user_id = p_user AND g.access = 'write' AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp();
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'gone'::text, NULL::timestamptz;
    RETURN;
  END IF;
  since := clock_timestamp() - INTERVAL '1 hour';
  RETURN QUERY
    SELECT f.limited_by, f.at + INTERVAL '1 hour' FROM (
      (SELECT 'grant_limit'::text AS limited_by, w.at FROM app_writes w
       WHERE w.user_id = p_user AND w.grant_id = p_grant AND w.at > since ORDER BY w.at DESC OFFSET per_grant - 1 LIMIT 1)
      UNION ALL
      (SELECT 'user_limit'::text, w.at FROM app_writes w
       WHERE w.user_id = p_user AND w.at > since ORDER BY w.at DESC OFFSET per_user - 1 LIMIT 1)
    ) f ORDER BY f.at DESC LIMIT 1;
  IF FOUND THEN RETURN; END IF;
  INSERT INTO app_writes (user_id, grant_id) VALUES (p_user, p_grant);
  RETURN QUERY SELECT 'ok'::text, NULL::timestamptz;
END $$;
REVOKE ALL ON FUNCTION reserve_app_write(uuid, uuid, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION reserve_app_write(uuid, uuid, integer, integer) TO ka_api;

-- One mail collects several changes while it waits. The new kind of account mail has no channel, like the others.
GRANT UPDATE (payload) ON outbox TO ka_api;
ALTER TABLE outbox DROP CONSTRAINT outbox_channel_or_account;
ALTER TABLE outbox ADD CONSTRAINT outbox_channel_or_account CHECK (
  channel_id IS NOT NULL OR coalesce(payload->>'kind', '') IN
    ('confirm_account', 'reset_password', 'reset_provider_only', 'password_changed', 'app_changes'));

GRANT SELECT, INSERT, UPDATE (undone_at) ON monitor_changes TO ka_api;
GRANT SELECT, INSERT ON app_writes TO ka_api;
GRANT SELECT ON monitor_changes, app_writes TO ka_readonly;

-- As in 20261226000100, with the two new tables.
CREATE OR REPLACE PROCEDURE ka_housekeeping(job_id integer, config jsonb)
LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM users                 WHERE is_guest AND guest_expires_at < now();
  DELETE FROM monitors              WHERE deleted_at < now() - INTERVAL '30 days';
  DELETE FROM refresh_tokens        WHERE expires_at < now() - INTERVAL '1 day';
  DELETE FROM oauth_codes           WHERE expires_at < now() - INTERVAL '1 day';
  DELETE FROM oauth_tokens          WHERE expires_at < now() - INTERVAL '1 day';
  DELETE FROM oauth_grants          WHERE least(expires_at, revoked_at) < now() - INTERVAL '1 day';
  DELETE FROM app_writes            WHERE at < now() - INTERVAL '1 day';
  DELETE FROM monitor_changes       WHERE at < now() - INTERVAL '90 days';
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
