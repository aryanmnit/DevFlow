# Requirements Document

## Introduction

This spec covers Week 1 of DevFlow v2: the repository foundation and the first piece of the ingestion pipeline. It sets up a pnpm monorepo over the existing folders, a local Docker Compose stack (TimescaleDB on PostgreSQL 16 and Redis 7), an initial SQL schema with all 12 tables from the project definition, and a NestJS API that receives signed GitHub webhooks, rejects duplicate deliveries, and stores events.

Queueing through Redis/BullMQ, retries, and the dead-letter queue are Week 2 scope. In Week 1 the Webhook_Endpoint writes accepted events directly to the events table. Redis is started by the Compose_Stack so later weeks can use it without changing infrastructure.

## Glossary

- **Workspace**: The pnpm monorepo rooted at the repository root, defined by `pnpm-workspace.yaml` and the root `package.json`.
- **Workspace_Package**: One of the member packages: `apps/api`, `apps/web`, `apps/worker`, `services/detector`, `simulator`.
- **Compose_Stack**: The services defined in `infra/docker-compose.yml`.
- **Database**: The PostgreSQL 16 instance with the TimescaleDB extension, run from the `timescale/timescaledb:latest-pg16` image.
- **Schema_Script**: The SQL file `infra/database/001_init.sql`.
- **API**: The NestJS application in `apps/api`.
- **Webhook_Endpoint**: The `POST /webhooks/github` route of the API.
- **Signature_Verifier**: The API component that validates the `X-Hub-Signature-256` header against the raw request body.
- **Event_Store**: The API component that writes webhook events to the `events` table.
- **Webhook_Secret**: The shared secret configured in GitHub and supplied to the API through the `GITHUB_WEBHOOK_SECRET` environment variable.
- **Raw_Body**: The exact bytes of the HTTP request body as received, before JSON parsing.
- **Delivery_ID**: The value of the `X-GitHub-Delivery` request header, a unique identifier GitHub assigns to each webhook delivery.
- **Event_Type**: The value of the `X-GitHub-Event` request header (for example `pull_request`, `push`, `check_run`, `deployment`).
- **Expected_Signature**: The string `sha256=` followed by the lowercase hex HMAC-SHA256 digest of the Raw_Body keyed with the Webhook_Secret.
- **Hypertable**: A TimescaleDB table partitioned by time, created with `create_hypertable`.

## Requirements

### Requirement 1: pnpm monorepo

**User Story:** As a developer, I want a pnpm workspace over the existing folders, so that I can install, build, and test every package from the repository root.

#### Acceptance Criteria

1. THE Workspace SHALL declare `apps/api`, `apps/web`, `apps/worker`, `services/detector`, and `simulator` as members in `pnpm-workspace.yaml`.
2. THE Workspace SHALL contain a `package.json` with a unique `name` field in each Workspace_Package directory.
3. THE Workspace SHALL keep the `packageManager` field already present in the root `package.json`.
4. THE Workspace SHALL provide root scripts `build`, `test`, and `lint` that run the matching script in every Workspace_Package that defines it.
5. THE Workspace SHALL provide a shared base TypeScript configuration at the repository root that Workspace_Package configurations extend.
6. WHEN a developer runs `pnpm install` at the repository root, THE Workspace SHALL install dependencies for all Workspace_Packages without errors.
7. WHEN a developer runs `pnpm test` at the repository root, THE Workspace SHALL run the API unit tests and exit with code 0 when all tests pass.

### Requirement 2: Local infrastructure

**User Story:** As a developer, I want one command to start the database and Redis, so that I can run DevFlow locally.

#### Acceptance Criteria

1. THE Compose_Stack SHALL define a database service using the image `timescale/timescaledb:latest-pg16`.
2. THE Compose_Stack SHALL define a Redis service using the image `redis:7`.
3. THE Compose_Stack SHALL mount `infra/database` into the database container's `/docker-entrypoint-initdb.d` directory so the Schema_Script runs on first initialization.
4. THE Compose_Stack SHALL store database data in a named volume.
5. THE Compose_Stack SHALL define a health check for the database service and for the Redis service.
6. THE Compose_Stack SHALL read database credentials from environment variables with defaults documented in an `.env.example` file.
7. THE Workspace SHALL exclude `.env` files from version control through `.gitignore`.

### Requirement 3: Database schema

**User Story:** As a developer, I want the full Section 7 schema created at startup, so that later weeks can build on stable tables and constraints.

#### Acceptance Criteria

1. THE Schema_Script SHALL enable the `timescaledb` extension.
2. THE Schema_Script SHALL create the tables `repositories`, `services`, `events`, `deployments`, `metrics`, `anomalies`, `incidents`, `suspects`, `summaries`, `dead_letters`, `users`, and `memberships`.
3. THE Schema_Script SHALL create each table with the fields listed for it in Section 7 of the project definition.
4. THE Schema_Script SHALL define a UNIQUE constraint on `events.delivery_id`.
5. THE Schema_Script SHALL define a UNIQUE constraint on `incidents.dedupe_key`.
6. THE Schema_Script SHALL define a UNIQUE constraint on `repositories.github_id`.
7. THE Schema_Script SHALL define a UNIQUE constraint on `users.github_id`.
8. THE Schema_Script SHALL convert the `metrics` table into a Hypertable partitioned on the `time` column.
9. THE Schema_Script SHALL define foreign keys from each reference column (for example `events.repo_id`, `deployments.event_id`, `suspects.incident_id`) to the referenced table's primary key.
10. THE Schema_Script SHALL store `events.payload`, `anomalies.evidence`, `suspects.breakdown`, and `summaries.json` as `JSONB`.
11. THE Schema_Script SHALL store every timestamp column as `TIMESTAMPTZ`.
12. THE Schema_Script SHALL define `memberships` with a composite primary key of user and repository.
13. WHEN the Schema_Script is run against an empty Database, THE Schema_Script SHALL complete without errors.

### Requirement 4: Webhook signature verification

**User Story:** As an operator, I want every GitHub webhook authenticated, so that DevFlow only stores events sent by GitHub.

#### Acceptance Criteria

1. THE Webhook_Endpoint SHALL accept HTTP POST requests at the path `/webhooks/github`.
2. THE API SHALL preserve the Raw_Body of requests to the Webhook_Endpoint for signature verification.
3. THE Signature_Verifier SHALL compute the Expected_Signature from the Raw_Body and the Webhook_Secret.
4. THE Signature_Verifier SHALL compare the received signature to the Expected_Signature using `crypto.timingSafeEqual`.
5. IF the received signature and the Expected_Signature differ in byte length, THEN THE Signature_Verifier SHALL treat the signature as invalid without calling `crypto.timingSafeEqual`.
6. IF the `X-Hub-Signature-256` header is missing, THEN THE Webhook_Endpoint SHALL respond with HTTP 401 and store no event.
7. IF the `X-Hub-Signature-256` header does not start with the prefix `sha256=`, THEN THE Webhook_Endpoint SHALL respond with HTTP 401 and store no event.
8. IF the received signature does not match the Expected_Signature, THEN THE Webhook_Endpoint SHALL respond with HTTP 401 and store no event.
9. THE Webhook_Endpoint SHALL verify the signature before parsing or acting on any part of the request body.
10. IF the `GITHUB_WEBHOOK_SECRET` environment variable is missing or empty at startup, THEN THE API SHALL exit with a non-zero code and an error message naming the variable.
11. THE API SHALL exclude the Webhook_Secret and the received signature value from all log output.

### Requirement 5: Duplicate delivery handling

**User Story:** As an operator, I want repeated GitHub deliveries ignored, so that each delivery produces exactly one stored event.

#### Acceptance Criteria

1. IF the `X-GitHub-Delivery` header is missing on a request with a valid signature, THEN THE Webhook_Endpoint SHALL respond with HTTP 400 and store no event.
2. IF the `X-GitHub-Event` header is missing on a request with a valid signature, THEN THE Webhook_Endpoint SHALL respond with HTTP 400 and store no event.
3. WHEN a validly signed request arrives with a Delivery_ID not present in the `events` table, THE Webhook_Endpoint SHALL store one event and respond with HTTP 202 and a body containing `"status": "accepted"` and the Delivery_ID.
4. WHEN a validly signed request arrives with a Delivery_ID already present in the `events` table, THE Webhook_Endpoint SHALL respond with HTTP 200 and a body containing `"status": "duplicate"` and the Delivery_ID.
5. WHEN a validly signed request arrives with a Delivery_ID already present in the `events` table, THE Event_Store SHALL leave the existing event row unchanged.
6. WHEN two or more validly signed requests with the same Delivery_ID arrive concurrently, THE Event_Store SHALL store exactly one event row.
7. THE Event_Store SHALL rely on the UNIQUE constraint on `events.delivery_id` for duplicate detection rather than a separate read-before-write check.

### Requirement 6: Event persistence

**User Story:** As a developer, I want accepted webhooks stored in a common format, so that later modules can query them.

#### Acceptance Criteria

1. WHEN the Event_Store stores an event, THE Event_Store SHALL set `delivery_id` to the Delivery_ID.
2. WHEN the Event_Store stores an event, THE Event_Store SHALL set `type` to the Event_Type.
3. WHEN the Event_Store stores an event, THE Event_Store SHALL set `payload` to the parsed JSON request body.
4. WHEN the Event_Store stores an event whose payload contains `sender.login`, THE Event_Store SHALL set `actor` to that value.
5. WHEN the Event_Store stores an event, THE Event_Store SHALL set `occurred_at` to the time the API received the request.
6. WHEN the Event_Store stores an event whose payload contains `repository.id`, THE Event_Store SHALL upsert a `repositories` row keyed on `github_id` using `repository.id` and `repository.full_name`, and set `events.repo_id` to that row's id.
7. WHEN the Event_Store stores an event whose payload lacks `repository.id`, THE Event_Store SHALL set `events.repo_id` to NULL.
8. IF the validly signed Raw_Body is not valid JSON, THEN THE Webhook_Endpoint SHALL respond with HTTP 400 and store no event.
9. IF the Database is unavailable while storing an event, THEN THE Webhook_Endpoint SHALL respond with HTTP 503 so GitHub can redeliver.
10. THE Webhook_Endpoint SHALL accept request bodies up to 25 MB, matching GitHub's maximum webhook payload size.

### Requirement 7: Unit tests

**User Story:** As a developer, I want automated tests for signature checks and duplicate handling, so that regressions in ingestion are caught before merge.

#### Acceptance Criteria

1. THE API SHALL include unit tests asserting that the Signature_Verifier accepts a signature computed with the Webhook_Secret over the Raw_Body.
2. THE API SHALL include unit tests asserting that the Signature_Verifier rejects a missing signature, a signature without the `sha256=` prefix, a signature of the wrong length, and a signature computed with a different secret.
3. THE API SHALL include a unit test asserting that the Signature_Verifier rejects a valid signature when one byte of the Raw_Body is changed.
4. THE API SHALL include unit tests asserting that the Webhook_Endpoint returns HTTP 202 for a first delivery and HTTP 200 with `"status": "duplicate"` for a repeated Delivery_ID.
5. THE API SHALL include a unit test asserting that a repeated Delivery_ID does not modify the stored event.
6. THE API SHALL include unit tests asserting that the Webhook_Endpoint returns HTTP 401 for invalid signatures and HTTP 400 for missing delivery or event headers.
7. THE API SHALL run its unit tests without requiring a running Database or Redis instance.
