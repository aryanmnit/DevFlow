-- DevFlow v2: initial schema (Week 1)
-- Creates the 12 tables from Section 7 of the project definition.
-- Run once against an empty database, e.g. via /docker-entrypoint-initdb.d.
--
-- Table creation runs in one transaction. CREATE EXTENSION and
-- create_hypertable run at top level.

CREATE EXTENSION IF NOT EXISTS timescaledb;

BEGIN;

CREATE TABLE repositories (
  id          BIGSERIAL PRIMARY KEY,
  github_id   BIGINT NOT NULL UNIQUE,
  name        TEXT   NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE services (
  id             BIGSERIAL PRIMARY KEY,
  repo_id        BIGINT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  name           TEXT   NOT NULL,
  path_patterns  TEXT[] NOT NULL DEFAULT '{}',
  depends_on     BIGINT[] NOT NULL DEFAULT '{}',  -- service ids; arrays cannot carry FKs
  UNIQUE (repo_id, name)
);

CREATE TABLE events (
  id           BIGSERIAL PRIMARY KEY,
  delivery_id  TEXT   NOT NULL,
  type         TEXT   NOT NULL,
  repo_id      BIGINT REFERENCES repositories(id) ON DELETE SET NULL,
  actor        TEXT,
  occurred_at  TIMESTAMPTZ NOT NULL,
  payload      JSONB  NOT NULL,
  CONSTRAINT events_delivery_id_key UNIQUE (delivery_id)
);
CREATE INDEX events_repo_occurred_idx ON events (repo_id, occurred_at DESC);

CREATE TABLE deployments (
  id           BIGSERIAL PRIMARY KEY,
  event_id     BIGINT NOT NULL REFERENCES events(id),
  service_id   BIGINT REFERENCES services(id),
  sha          TEXT   NOT NULL,
  status       TEXT   NOT NULL,
  started_at   TIMESTAMPTZ,
  finished_at  TIMESTAMPTZ
);

-- No primary key: TimescaleDB requires unique indexes on a hypertable to
-- include the partition column, and Section 7 lists no id for metrics.
CREATE TABLE metrics (
  time        TIMESTAMPTZ NOT NULL,
  service_id  BIGINT NOT NULL REFERENCES services(id),
  name        TEXT   NOT NULL,
  value       DOUBLE PRECISION NOT NULL
);

CREATE TABLE anomalies (
  id          BIGSERIAL PRIMARY KEY,
  service_id  BIGINT NOT NULL REFERENCES services(id),
  metric      TEXT   NOT NULL,
  score       DOUBLE PRECISION NOT NULL,
  onset_at    TIMESTAMPTZ NOT NULL,
  evidence    JSONB  NOT NULL
);

CREATE TABLE incidents (
  id           BIGSERIAL PRIMARY KEY,
  dedupe_key   TEXT   NOT NULL,
  service_id   BIGINT NOT NULL REFERENCES services(id),
  status       TEXT   NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  opened_at    TIMESTAMPTZ NOT NULL,
  resolved_at  TIMESTAMPTZ,
  CONSTRAINT incidents_dedupe_key_key UNIQUE (dedupe_key)
);

CREATE TABLE suspects (
  id           BIGSERIAL PRIMARY KEY,
  incident_id  BIGINT NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  event_id     BIGINT NOT NULL REFERENCES events(id),
  score        DOUBLE PRECISION NOT NULL CHECK (score >= 0 AND score <= 1),
  breakdown    JSONB  NOT NULL
);

CREATE TABLE summaries (
  id           BIGSERIAL PRIMARY KEY,
  incident_id  BIGINT  NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  json         JSONB   NOT NULL,
  validated    BOOLEAN NOT NULL DEFAULT false,
  model        TEXT    NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- event_id is nullable so failures that happen before an event row exists
-- can still be recorded (Week 2).
CREATE TABLE dead_letters (
  id         BIGSERIAL PRIMARY KEY,
  event_id   BIGINT REFERENCES events(id),
  error      TEXT    NOT NULL,
  attempts   INTEGER NOT NULL DEFAULT 0,
  failed_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE users (
  id         BIGSERIAL PRIMARY KEY,
  github_id  BIGINT NOT NULL UNIQUE,
  role       TEXT   NOT NULL DEFAULT 'viewer' CHECK (role IN ('admin', 'member', 'viewer'))
);

CREATE TABLE memberships (
  user_id  BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  repo_id  BIGINT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, repo_id)
);

COMMIT;

SELECT create_hypertable('metrics', 'time');
CREATE INDEX metrics_service_name_time_idx ON metrics (service_id, name, time DESC);
