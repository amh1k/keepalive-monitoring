-- migrate:up
-- A monitor's incidents go when the monitor is deleted (user decision, 2026-12-21). The API deletes them in
-- the same transaction as the soft delete; incident_events, outbox and alert_deliveries rows cascade.
GRANT DELETE ON incidents TO ka_api;

-- Incidents of monitors deleted before this rule.
DELETE FROM incidents i USING monitors m WHERE m.id = i.monitor_id AND m.deleted_at IS NOT NULL;

-- migrate:down
REVOKE DELETE ON incidents FROM ka_api;
