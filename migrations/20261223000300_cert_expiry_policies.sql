-- migrate:up
-- Existing alert settings that report an outage also get certificate warnings. Demo monitors don't.
UPDATE notification_policies p SET events = p.events || 'CERT_EXPIRY'::notify_event
FROM monitors m
WHERE m.id = p.monitor_id AND NOT m.is_demo AND 'DOWN' = ANY (p.events) AND NOT 'CERT_EXPIRY' = ANY (p.events);

-- migrate:down
-- Forward-only: fix mistakes with a new migration.
