-- migrate:up
-- docs/DATABASE.md section 4.2 Accounts and access

CREATE TABLE users (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  email            text,                                  -- NULL for guests
  email_verified_at timestamptz,                          -- set by the email link, or by a provider's verified email
  password_hash    text,                                  -- NULL for guests and Google/GitHub-only accounts
  is_guest         boolean     NOT NULL DEFAULT false,
  guest_expires_at timestamptz,                           -- pushed forward on activity (24 h)
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT users_guest_expiry    CHECK (is_guest = (guest_expires_at IS NOT NULL)),
  CONSTRAINT users_member_email    CHECK (is_guest OR email IS NOT NULL),
  CONSTRAINT users_email_shape     CHECK (email IS NULL OR (length(email) <= 254 AND position('@' IN email) > 1))
);
CREATE UNIQUE INDEX users_email_key       ON users (lower(email)) WHERE email IS NOT NULL;
CREATE INDEX        users_guest_expiry_idx ON users (guest_expires_at) WHERE is_guest;
CREATE TRIGGER users_updated_at BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- External logins. One account can have a password, a Google login and a GitHub login at once.
CREATE TABLE user_identities (
  provider         text        NOT NULL CHECK (provider IN ('google', 'github')),
  provider_subject text        NOT NULL CHECK (length(provider_subject) BETWEEN 1 AND 255),
                                                          -- Google: the ID token's "sub"; GitHub: numeric user id
  user_id          uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  email            text        CHECK (length(email) <= 254),   -- provider's verified email at link time
  created_at       timestamptz NOT NULL DEFAULT now(),
  last_used_at     timestamptz,
  PRIMARY KEY (provider, provider_subject),               -- the sign-in lookup
  CONSTRAINT user_identities_one_per_provider UNIQUE (user_id, provider)
);

-- Replaces users.refreshToken: one row per device, hashed, with rotation and reuse detection.
CREATE TABLE refresh_tokens (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  family_id   uuid        NOT NULL,                       -- every rotation of one sign-in shares it
  token_hash  bytea       NOT NULL UNIQUE,                -- sha256(token)
  user_agent  text        CHECK (length(user_agent) <= 512),
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,                                -- set when rotated; a second use revokes the family
  revoked_at  timestamptz
);
CREATE INDEX refresh_tokens_user_idx   ON refresh_tokens (user_id);
CREATE INDEX refresh_tokens_family_idx ON refresh_tokens (family_id);
CREATE INDEX refresh_tokens_expiry_idx ON refresh_tokens (expires_at);

-- Project tokens for the deploy webhook (POST /api/v2/deploys).
CREATE TABLE api_tokens (
  id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name         text        NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  token_prefix text        NOT NULL,                      -- e.g. "ka_8f3a", shown in the UI
  token_hash   bytea       NOT NULL UNIQUE,
  scopes       text[]      NOT NULL DEFAULT '{deploys:write}',
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at   timestamptz
);
CREATE INDEX api_tokens_user_idx ON api_tokens (user_id);

-- migrate:down
-- Forward-only: fix mistakes with a new migration.
