-- DevFlow v2: Week 2 schema changes for idempotent queue processing.
-- Runs after 001_init.sql: /docker-entrypoint-initdb.d executes files in
-- name order, and only when the db-data volume is empty.
--
-- Existing local volumes will NOT pick this file up automatically. Either
-- recreate the volume:
--   docker compose -f infra/docker-compose.yml down -v
-- or apply it manually against the running database:
--   psql "$DATABASE_URL" -f infra/database/002_week2.sql

BEGIN;

-- One deployment row per event, so worker retries cannot duplicate it.
ALTER TABLE deployments ADD CONSTRAINT deployments_event_id_key UNIQUE (event_id);

-- Set when a dead letter is replayed; NULL means the dead letter is open.
ALTER TABLE dead_letters ADD COLUMN replayed_at TIMESTAMPTZ;

-- At most one open dead letter per event. Replayed rows are kept as history.
CREATE UNIQUE INDEX dead_letters_open_event_idx
  ON dead_letters (event_id) WHERE replayed_at IS NULL;

COMMIT;
