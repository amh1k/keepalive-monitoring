-- migrate:up
-- docs/DATABASE.md sections 4.2 (connected apps), 4.8 (permissions) and 6 (housekeeping)

-- An app that a member let read the account through the MCP server, by pressing Allow. Ending the row ends its tokens.
CREATE TABLE oauth_grants (
  id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  client_id    text        NOT NULL CHECK (length(client_id) <= 500),            -- the https address of the app's document
  client_name  text        NOT NULL CHECK (length(client_name) BETWEEN 1 AND 60), -- what the app calls itself
  scopes       text[]      NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  expires_at   timestamptz NOT NULL,                      -- pushed forward by every renewal
  revoked_at   timestamptz
);
CREATE INDEX oauth_grants_user_idx ON oauth_grants (user_id);

-- The code that goes back to the app through the browser. It works once, for a minute, and makes the grant.
CREATE TABLE oauth_codes (
  code_hash      bytea       PRIMARY KEY,                 -- sha256(code)
  user_id        uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  client_id      text        NOT NULL,
  client_name    text        NOT NULL,
  redirect_uri   text        NOT NULL,
  code_challenge text        NOT NULL,                    -- PKCE, S256
  scopes         text[]      NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz NOT NULL,
  used_at        timestamptz,
  grant_id       uuid        REFERENCES oauth_grants (id) ON DELETE CASCADE  -- made with it; a second use ends it
);
CREATE INDEX oauth_codes_user_idx  ON oauth_codes (user_id);
CREATE INDEX oauth_codes_grant_idx ON oauth_codes (grant_id);

CREATE TABLE oauth_tokens (
  token_hash bytea       PRIMARY KEY,                     -- sha256(token)
  grant_id   uuid        NOT NULL REFERENCES oauth_grants (id) ON DELETE CASCADE,
  kind       text        NOT NULL CHECK (kind IN ('access', 'refresh')),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at    timestamptz                                  -- refresh tokens: when it was replaced
);
CREATE INDEX oauth_tokens_grant_idx  ON oauth_tokens (grant_id);
CREATE INDEX oauth_tokens_expiry_idx ON oauth_tokens (expires_at);

-- Rows go with their user or through housekeeping, so the API needs no DELETE.
GRANT SELECT, INSERT, UPDATE ON oauth_grants, oauth_codes, oauth_tokens TO ka_api;
-- Without the hashes and the challenge.
GRANT SELECT ON oauth_grants TO ka_readonly;
GRANT SELECT (user_id, client_id, client_name, redirect_uri, scopes, created_at, expires_at, used_at, grant_id) ON oauth_codes TO ka_readonly;
GRANT SELECT (grant_id, kind, created_at, expires_at, used_at) ON oauth_tokens TO ka_readonly;

-- The job added in 20261211000900 calls this procedure by name, so it runs the new version.
CREATE OR REPLACE PROCEDURE ka_housekeeping(job_id integer, config jsonb)
LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM users                 WHERE is_guest AND guest_expires_at < now();
  DELETE FROM monitors              WHERE deleted_at < now() - INTERVAL '30 days';
  DELETE FROM refresh_tokens        WHERE expires_at < now() - INTERVAL '1 day';
  DELETE FROM oauth_codes           WHERE expires_at < now() - INTERVAL '1 day';
  DELETE FROM oauth_tokens          WHERE expires_at < now() - INTERVAL '1 day';
  DELETE FROM oauth_grants          WHERE least(expires_at, revoked_at) < now() - INTERVAL '1 day';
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
