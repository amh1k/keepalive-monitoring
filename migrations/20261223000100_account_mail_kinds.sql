-- migrate:up
-- docs/DATABASE.md section 4.6: the password reset mails are account mail too, so they have no channel.
-- coalesce: with a NULL kind the old check was NULL, which PostgreSQL treats as passing.
ALTER TABLE outbox DROP CONSTRAINT outbox_channel_or_account;
ALTER TABLE outbox ADD CONSTRAINT outbox_channel_or_account CHECK (
  channel_id IS NOT NULL OR coalesce(payload->>'kind', '') IN
    ('confirm_account', 'reset_password', 'reset_provider_only', 'password_changed'));

-- migrate:down
-- Forward-only: fix mistakes with a new migration.
