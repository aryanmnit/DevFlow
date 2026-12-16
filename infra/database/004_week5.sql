-- DevFlow v2: Week 5 schema changes for the correlation engine.
-- Runs after 003_week4.sql on an empty volume. Apply to an existing database with:
--   psql "$DATABASE_URL" -f infra/database/004_week5.sql
BEGIN;
-- One suspects row per incident and deployment event, so re-correlation
-- cannot duplicate suspects.
ALTER TABLE suspects ADD CONSTRAINT suspects_incident_event_key UNIQUE (incident_id, event_id);
-- Candidate lookup: deployments by start time.
CREATE INDEX deployments_started_at_idx ON deployments (started_at);
-- Related-event lookup by sha.
CREATE INDEX events_pr_merge_sha_idx ON events ((payload->'pull_request'->>'merge_commit_sha')) WHERE type = 'pull_request';
CREATE INDEX events_pr_head_sha_idx ON events ((payload->'pull_request'->'head'->>'sha')) WHERE type = 'pull_request';
CREATE INDEX events_push_after_idx ON events ((payload->>'after')) WHERE type = 'push';
CREATE INDEX events_check_head_sha_idx ON events ((payload->'check_run'->>'head_sha')) WHERE type = 'check_run';
COMMIT;
