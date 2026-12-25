-- migrate:up
-- docs/DATABASE.md section 4.6 Notifications and the outbox

CREATE TABLE notification_channels (
  id                 uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            uuid         NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  type               channel_type NOT NULL,
  name               text         NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  config_enc         bytea        NOT NULL,               -- encrypted JSON: webhook URL, email, chat id
  enc_key_id         smallint     NOT NULL,
  signing_secret_enc bytea,                               -- WEBHOOK only: HMAC-SHA256 key
  is_demo_feed       boolean      NOT NULL DEFAULT false, -- guest's copy of the public demo Discord feed
  enabled            boolean      NOT NULL DEFAULT true,
  verified_at        timestamptz,
  created_at         timestamptz  NOT NULL DEFAULT now(),
  updated_at         timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT notification_channels_id_user_key UNIQUE (id, user_id),
  CONSTRAINT notification_channels_secret CHECK (type = 'WEBHOOK' OR signing_secret_enc IS NULL)
);
CREATE INDEX notification_channels_user_idx ON notification_channels (user_id);
CREATE TRIGGER notification_channels_updated_at BEFORE UPDATE ON notification_channels
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE notification_policies (
  monitor_id             uuid           NOT NULL,
  channel_id             uuid           NOT NULL,
  user_id                uuid           NOT NULL,
  events                 notify_event[] NOT NULL DEFAULT '{DOWN,RECOVERED}',
  quiet_from             time,                            -- daily quiet window, in quiet_tz
  quiet_to               time,
  quiet_tz               text,
  renotify_minutes       integer        CHECK (renotify_minutes BETWEEN 5 AND 1440),
  escalate_after_minutes integer        NOT NULL DEFAULT 0 CHECK (escalate_after_minutes BETWEEN 0 AND 1440),
  created_at             timestamptz    NOT NULL DEFAULT now(),
  PRIMARY KEY (monitor_id, channel_id),
  FOREIGN KEY (monitor_id, user_id) REFERENCES monitors (id, user_id)              ON DELETE CASCADE,
  FOREIGN KEY (channel_id, user_id) REFERENCES notification_channels (id, user_id) ON DELETE CASCADE,
  CONSTRAINT notification_policies_quiet  CHECK ((quiet_from IS NULL) = (quiet_to IS NULL)
                                                 AND (quiet_from IS NULL) = (quiet_tz IS NULL)),
  CONSTRAINT notification_policies_events CHECK (cardinality(events) >= 1)
);
CREATE INDEX notification_policies_channel_idx ON notification_policies (channel_id);

CREATE TABLE outbox (
  id              uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key text          NOT NULL UNIQUE,
  user_id         uuid          NOT NULL,
  channel_id      uuid          NOT NULL,
  incident_id     uuid,                                   -- NULL for regressions, tests ...
  event_type      notify_event  NOT NULL,
  payload         jsonb         NOT NULL,                 -- everything needed to render the message
  traceparent     text,
  status          outbox_status NOT NULL DEFAULT 'PENDING',
  attempts        smallint      NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz   NOT NULL DEFAULT now(),   -- PENDING: due time. SENDING: lease expiry.
  claimed_by      text,                                   -- notifier instance, for debugging
  last_error      text          CHECK (length(last_error) <= 1024),
  created_at      timestamptz   NOT NULL DEFAULT now(),
  delivered_at    timestamptz,
  FOREIGN KEY (channel_id, user_id)  REFERENCES notification_channels (id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (incident_id, user_id) REFERENCES incidents (id, user_id)             ON DELETE CASCADE,
  CONSTRAINT outbox_delivered CHECK ((status = 'DELIVERED') = (delivered_at IS NOT NULL))
);
-- The notifier's only hot query. The partial index holds just the rows still in flight, so it stays
-- tiny while DELIVERED rows accumulate.
CREATE INDEX outbox_due_idx             ON outbox (next_attempt_at) WHERE status IN ('PENDING', 'SENDING');
CREATE INDEX outbox_incident_channel_idx ON outbox (incident_id, channel_id, created_at DESC)
  WHERE incident_id IS NOT NULL;
CREATE INDEX outbox_failed_idx          ON outbox (user_id, created_at DESC) WHERE status = 'FAILED';
CREATE INDEX outbox_delivered_idx       ON outbox (delivered_at) WHERE status = 'DELIVERED';

CREATE TABLE alert_deliveries (
  id              bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  outbox_id       uuid,                                   -- no FK: outbox rows go after 7 days, this log stays 90
  idempotency_key text        NOT NULL,
  user_id         uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  channel_id      uuid        NOT NULL,
  attempt         smallint    NOT NULL CHECK (attempt >= 1),
  delivered       boolean     NOT NULL,
  http_status     smallint,
  latency_ms      integer,
  error           text        CHECK (length(error) <= 1024),
  at              timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (channel_id, user_id) REFERENCES notification_channels (id, user_id) ON DELETE CASCADE  -- same owner
);
-- At most one recorded success per alert: the notifier's "already delivered?" check is a unique lookup.
CREATE UNIQUE INDEX alert_deliveries_one_success ON alert_deliveries (idempotency_key) WHERE delivered;
CREATE INDEX alert_deliveries_channel_idx ON alert_deliveries (channel_id, at DESC);
CREATE INDEX alert_deliveries_at_idx      ON alert_deliveries (at);

-- migrate:down
-- Forward-only: fix mistakes with a new migration.
