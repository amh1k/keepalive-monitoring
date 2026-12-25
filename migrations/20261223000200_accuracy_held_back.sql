-- migrate:up
-- docs/DATABASE.md section 4.1: a false alert that the quorum held back.
-- Alone in its file: a new enum value can't be used in the transaction that adds it.
ALTER TYPE accuracy_kind ADD VALUE 'HELD_BACK';

-- migrate:down
-- Forward-only: fix mistakes with a new migration.
