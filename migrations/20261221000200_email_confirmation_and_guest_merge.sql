-- migrate:up
-- docs/DATABASE.md sections 4.2 (pending email), 4.6 (account mail in the outbox) and 4.9 (moving a guest's monitors)

-- A password sign-up or "Save my monitors" leaves a guest holding an unconfirmed address until the link is
-- clicked. It reserves nothing: several guests may hold the same pending address; the first click wins.
-- A member whose address was taken by a provider sign-in before it was confirmed keeps it here too (detached).
ALTER TABLE users ADD COLUMN pending_email text
  CONSTRAINT users_pending_email_shape CHECK (pending_email IS NULL OR (length(pending_email) <= 254 AND position('@' IN pending_email) > 1));
ALTER TABLE users DROP CONSTRAINT users_member_email;
ALTER TABLE users ADD CONSTRAINT users_member_email CHECK (is_guest OR email IS NOT NULL OR pending_email IS NOT NULL);
CREATE INDEX users_pending_email_idx ON users (lower(pending_email)) WHERE pending_email IS NOT NULL;

-- Account confirmation mail has no channel: the address travels encrypted in the payload.
ALTER TABLE outbox ALTER COLUMN channel_id DROP NOT NULL;
ALTER TABLE outbox ADD CONSTRAINT outbox_channel_or_account
  CHECK (channel_id IS NOT NULL OR payload->>'kind' = 'confirm_account');
ALTER TABLE alert_deliveries ALTER COLUMN channel_id DROP NOT NULL;

-- A monitor's incidents and regressions follow it when it changes owner.
ALTER TABLE incidents DROP CONSTRAINT incidents_monitor_id_user_id_fkey,
  ADD CONSTRAINT incidents_monitor_id_user_id_fkey FOREIGN KEY (monitor_id, user_id)
    REFERENCES monitors (id, user_id) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE regressions DROP CONSTRAINT regressions_monitor_id_user_id_fkey,
  ADD CONSTRAINT regressions_monitor_id_user_id_fkey FOREIGN KEY (monitor_id, user_id)
    REFERENCES monitors (id, user_id) ON DELETE CASCADE ON UPDATE CASCADE;

-- Moves a guest's chosen monitors, with their checks, incidents and regressions, to a member. Runs with the
-- owner's rights so ka_api needs no UPDATE on incidents or regressions. Demo monitors never move. The rows
-- that point at the guest's own channels, deploys, groups or status pages are dropped or unlinked first.
CREATE FUNCTION move_guest_monitors(guest uuid, member uuid, keep uuid[]) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  ids uuid[];
BEGIN
  IF NOT EXISTS (SELECT 1 FROM users WHERE id = guest AND is_guest) THEN
    RAISE EXCEPTION 'not a guest' USING ERRCODE = 'P0001';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM users WHERE id = member AND NOT is_guest) THEN
    RAISE EXCEPTION 'not a member' USING ERRCODE = 'P0001';
  END IF;
  SELECT coalesce(array_agg(id), '{}') INTO ids FROM monitors
    WHERE user_id = guest AND id = ANY(keep) AND NOT is_demo AND deleted_at IS NULL;
  IF cardinality(ids) = 0 THEN RETURN 0; END IF;

  DELETE FROM outbox o USING incidents i WHERE o.incident_id = i.id AND i.monitor_id = ANY(ids);
  DELETE FROM notification_policies WHERE monitor_id = ANY(ids);
  DELETE FROM status_page_monitors WHERE monitor_id = ANY(ids);
  DELETE FROM monitor_deploy_links WHERE monitor_id = ANY(ids);
  UPDATE incidents SET group_id = NULL, suspected_deploy_id = NULL, acknowledged_by = NULL WHERE monitor_id = ANY(ids);
  UPDATE regressions SET deploy_id = NULL WHERE monitor_id = ANY(ids);

  -- incidents and regressions follow through ON UPDATE CASCADE.
  UPDATE monitors SET user_id = member WHERE id = ANY(ids);
  RETURN cardinality(ids);
END $$;
REVOKE ALL ON FUNCTION move_guest_monitors(uuid, uuid, uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION move_guest_monitors(uuid, uuid, uuid[]) TO ka_api;

-- migrate:down
-- Forward-only: fix mistakes with a new migration.
