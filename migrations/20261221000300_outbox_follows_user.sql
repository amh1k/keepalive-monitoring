-- migrate:up
-- docs/DATABASE.md section 4.6: account confirmation mail has no channel to cascade from, so every outbox
-- row now goes with its user directly (a deleted guest's unsent link is never mailed).
-- Rows whose user is already gone (account mail written before this constraint) go first.
DELETE FROM outbox o WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id = o.user_id);
ALTER TABLE outbox ADD CONSTRAINT outbox_user_id_fkey
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE NOT VALID;
ALTER TABLE outbox VALIDATE CONSTRAINT outbox_user_id_fkey;

-- migrate:down
-- Forward-only: fix mistakes with a new migration.
