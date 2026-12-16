-- DevFlow v2: Week 4 schema changes for anomaly detection.
-- Runs after 002_week2.sql on an empty volume. Apply to an existing database with:
--   psql "$DATABASE_URL" -f infra/database/003_week4.sql
BEGIN;

-- Same key as incidents.dedupe_key (service_id:metric:onset floored to 10 min),
-- so re-scanning the same range cannot duplicate anomaly rows.
ALTER TABLE anomalies ADD COLUMN dedupe_key TEXT;
ALTER TABLE anomalies ADD CONSTRAINT anomalies_dedupe_key_key UNIQUE (dedupe_key);

-- Links an anomaly to the incident it opened. Auto-resolution reads the
-- metric and baseline from here.
ALTER TABLE anomalies ADD COLUMN incident_id BIGINT REFERENCES incidents(id) ON DELETE SET NULL;
CREATE INDEX anomalies_incident_id_idx ON anomalies (incident_id);

CREATE INDEX incidents_open_idx ON incidents (status) WHERE status = 'open';

COMMIT;
