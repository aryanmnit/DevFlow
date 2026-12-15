# Requirements Document

## Introduction

This spec covers Week 2 of DevFlow v2: asynchronous event processing. It builds on the Week 1 ingestion path in `apps/api`, which verifies GitHub webhook signatures and stores each delivery once in the `events` table.

Week 2 adds a Redis-backed BullMQ queue between ingestion and processing. After the API stores an event, it enqueues a job whose job ID is the delivery ID, so a delivery is never queued twice. A new `apps/worker` package consumes the queue. For `deployment` events it inserts a row into `deployments`. Failed jobs are retried with exponential backoff and jitter up to 5 attempts. After the final failure the worker records the job in `dead_letters`, and an operator can replay it through `POST /dlq/:id/replay`.

Week 2 ends with a replay test: the same signed webhook is sent 1,000 times while the worker is killed and restarted mid-run, and the test asserts exactly one event row and one deployment row.

Out of scope: service mapping for deployments (`deployments.service_id` stays NULL), `deployment_status` and other event-specific processing, GitHub OAuth, JWT, and role-based access (Week 7), and the dashboard view of the dead-letter queue.

All work follows `.kiro/steering/git-safety.md`: `.env` and real secrets are never committed, and `.env.example` holds placeholders only.

## Glossary

- **Workspace**: The pnpm monorepo rooted at the repository root, defined in Week 1.
- **Compose_Stack**: The services defined in `infra/docker-compose.yml`, defined in Week 1.
- **API**: The NestJS application in `apps/api`.
- **Webhook_Endpoint**: The `POST /webhooks/github` route of the API, built in Week 1.
- **Replay_Endpoint**: The `POST /dlq/:id/replay` route of the API.
- **Event_Store**: The API component that writes webhook events to the `events` table, built in Week 1.
- **Event_Queue**: The BullMQ queue named `events`, stored in Redis.
- **Enqueuer**: The API component that adds jobs to the Event_Queue.
- **Worker**: The Node.js process in the new `apps/worker` package that consumes jobs from the Event_Queue.
- **Event_Processor**: The Worker component that loads an event by Delivery_ID and applies its type-specific side effects.
- **Dead_Letter_Writer**: The Worker component that writes rows to the `dead_letters` table.
- **Dead_Letter_Reconciler**: The Worker component that, at startup, records dead letters for jobs that reached the failed state without a matching open Dead_Letter.
- **Delivery_ID**: The value of the `X-GitHub-Delivery` request header.
- **Job**: A BullMQ job in the Event_Queue whose data is `{ "deliveryId": <Delivery_ID> }`.
- **Job_ID**: The BullMQ job identifier. For every Job, the Job_ID equals the Delivery_ID.
- **Attempt**: One execution of the Event_Processor for a Job.
- **Retryable_Error**: An error thrown during an Attempt that may succeed on a later Attempt, for example a lost database connection.
- **Permanent_Error**: An error that no later Attempt can fix, for example a `deployment` payload without a `deployment.sha` string.
- **Final_Failure**: The state of a Job that has failed its 5th Attempt, failed with a Permanent_Error, or exceeded BullMQ's stalled-job limit.
- **Dead_Letter**: A row in the `dead_letters` table.
- **Open_Dead_Letter**: A Dead_Letter whose `replayed_at` column is NULL.
- **Deployment_Event**: An event whose `type` is `deployment`.
- **Migration_Script**: The SQL file `infra/database/002_week2.sql`.
- **Admin_Token**: A shared secret supplied through the `DLQ_ADMIN_TOKEN` environment variable that authorizes calls to the Replay_Endpoint until Week 7 authentication replaces it.
- **Replay_Test**: The automated end-to-end test that sends the same signed webhook 1,000 times while killing the Worker.

## Requirements

### Requirement 1: Schema changes for idempotent processing

**User Story:** As a developer, I want database constraints that make processing and dead-lettering idempotent, so that retries and crashes cannot create duplicate rows.

#### Acceptance Criteria

1. THE Migration_Script SHALL add a UNIQUE constraint on `deployments.event_id`.
2. THE Migration_Script SHALL add a nullable `replayed_at TIMESTAMPTZ` column to `dead_letters`.
3. THE Migration_Script SHALL add a partial unique index on `dead_letters.event_id` covering only rows where `replayed_at` is NULL.
4. THE Migration_Script SHALL be placed in `infra/database` so the Compose_Stack applies it after `001_init.sql` on first initialization.
5. WHEN the Migration_Script is run against a database initialized by `001_init.sql`, THE Migration_Script SHALL complete without errors.

### Requirement 2: Enqueue after ingestion

**User Story:** As an operator, I want every stored webhook handed to a queue exactly once, so that processing happens asynchronously and duplicates never reach the Worker twice.

#### Acceptance Criteria

1. WHEN the Event_Store inserts a new event, THE Enqueuer SHALL add a Job to the Event_Queue with Job_ID equal to the Delivery_ID.
2. WHEN the Event_Store reports that the Delivery_ID already exists, THE Enqueuer SHALL add a Job to the Event_Queue with Job_ID equal to the Delivery_ID.
3. WHILE a Job with a given Job_ID exists in the Event_Queue in any state, THE Enqueuer SHALL leave the Event_Queue unchanged when asked to add a Job with the same Job_ID.
4. THE Enqueuer SHALL set the Job data to an object containing only the `deliveryId` field.
5. THE Enqueuer SHALL add the Job only after the Event_Store transaction has committed.
6. IF Redis is unavailable while the Enqueuer adds a Job, THEN THE Webhook_Endpoint SHALL respond with HTTP 503 so GitHub can redeliver.
7. IF the Delivery_ID contains a character outside `A-Z`, `a-z`, `0-9`, `-`, and `_`, THEN THE Webhook_Endpoint SHALL respond with HTTP 400 and store no event.
8. IF the Delivery_ID is longer than 128 characters, THEN THE Webhook_Endpoint SHALL respond with HTTP 400 and store no event.
9. IF the Delivery_ID consists only of digits, THEN THE Webhook_Endpoint SHALL respond with HTTP 400 and store no event.
10. THE Webhook_Endpoint SHALL keep the Week 1 response codes and bodies: HTTP 202 with `"status": "accepted"` for a new Delivery_ID and HTTP 200 with `"status": "duplicate"` for a repeated Delivery_ID.

### Requirement 3: Worker package

**User Story:** As a developer, I want a separate worker process, so that event processing scales and fails independently of webhook ingestion.

#### Acceptance Criteria

1. THE Workspace SHALL contain an `apps/worker` package named `@devflow/worker` with `build`, `start`, `test`, and `lint` scripts.
2. WHEN the Worker starts, THE Worker SHALL consume Jobs from the Event_Queue.
3. IF the `DATABASE_URL` or `REDIS_URL` environment variable is missing or empty at startup, THEN THE Worker SHALL exit with a non-zero code and an error message naming the variable.
4. WHEN the Worker receives SIGTERM or SIGINT, THE Worker SHALL stop taking new Jobs, wait for active Attempts to finish, close its Redis and database connections, and exit with code 0.
5. THE Worker SHALL process Jobs with a configurable concurrency read from `WORKER_CONCURRENCY`, defaulting to 1 when the variable is unset.
6. THE Worker SHALL exclude event payloads, database credentials, and Redis credentials from all log output.

### Requirement 4: Event processing

**User Story:** As a developer, I want deployment webhooks turned into deployment rows, so that later weeks can correlate incidents with deployments.

#### Acceptance Criteria

1. WHEN the Event_Processor starts an Attempt, THE Event_Processor SHALL load the event row whose `delivery_id` equals the Job's `deliveryId`.
2. WHEN the Event_Processor processes a Deployment_Event, THE Event_Processor SHALL insert a `deployments` row with `event_id` set to the event's id.
3. WHEN the Event_Processor inserts a `deployments` row, THE Event_Processor SHALL set `sha` to the payload's `deployment.sha`.
4. WHEN the Event_Processor inserts a `deployments` row, THE Event_Processor SHALL set `status` to `created`.
5. WHEN the Event_Processor inserts a `deployments` row, THE Event_Processor SHALL set `started_at` to the payload's `deployment.created_at` when it is a valid ISO 8601 timestamp, and to the event's `occurred_at` otherwise.
6. WHEN the Event_Processor inserts a `deployments` row, THE Event_Processor SHALL set `service_id` and `finished_at` to NULL.
7. WHEN the Event_Processor processes a Deployment_Event whose `deployments` row already exists, THE Event_Processor SHALL leave the existing row unchanged and complete the Attempt successfully.
8. THE Event_Processor SHALL rely on the UNIQUE constraint on `deployments.event_id` for duplicate detection rather than a separate read-before-write check.
9. WHEN the Event_Processor processes an event whose type is not `deployment`, THE Event_Processor SHALL complete the Attempt successfully without writing any rows.
10. IF a Deployment_Event payload lacks a non-empty string at `deployment.sha`, THEN THE Event_Processor SHALL fail the Attempt with a Permanent_Error.
11. IF no event row exists for the Job's `deliveryId`, THEN THE Event_Processor SHALL fail the Attempt with a Permanent_Error.

### Requirement 5: Retries with backoff and jitter

**User Story:** As an operator, I want transient failures retried with spacing, so that brief outages do not lose events or overload dependencies.

#### Acceptance Criteria

1. THE Enqueuer SHALL set a maximum of 5 Attempts on every Job.
2. THE Enqueuer SHALL configure every Job with BullMQ's built-in exponential backoff and a jitter factor of 0.5.
3. THE Enqueuer SHALL read the backoff base delay from `QUEUE_BACKOFF_DELAY_MS`, defaulting to 1000 milliseconds when the variable is unset.
4. WHEN an Attempt fails with a Retryable_Error and fewer than 5 Attempts have been made, THE Worker SHALL schedule another Attempt after the backoff delay.
5. WHEN an Attempt fails with a Permanent_Error, THE Worker SHALL move the Job to Final_Failure without further Attempts.
6. WHEN the Worker process dies during an Attempt, THE Worker SHALL let BullMQ's stalled-job detection return the Job to the Event_Queue for another Attempt.

### Requirement 6: Dead letters

**User Story:** As an operator, I want permanently failed events recorded in the database, so that I can see what failed and why.

#### Acceptance Criteria

1. WHEN a Job reaches Final_Failure, THE Dead_Letter_Writer SHALL insert a Dead_Letter with `event_id` set to the id of the event whose `delivery_id` equals the Job_ID.
2. WHEN the Dead_Letter_Writer inserts a Dead_Letter, THE Dead_Letter_Writer SHALL set `attempts` to the number of Attempts made.
3. WHEN the Dead_Letter_Writer inserts a Dead_Letter, THE Dead_Letter_Writer SHALL set `error` to the final error message truncated to 2,000 characters.
4. WHEN the Dead_Letter_Writer inserts a Dead_Letter, THE Dead_Letter_Writer SHALL set `failed_at` to the time of the Final_Failure.
5. IF no event row exists for the failed Job's Job_ID, THEN THE Dead_Letter_Writer SHALL insert the Dead_Letter with `event_id` set to NULL.
6. WHILE an Open_Dead_Letter exists for an event, THE Dead_Letter_Writer SHALL insert no further Dead_Letter for that event.
7. THE Dead_Letter_Writer SHALL exclude stack traces and event payloads from the `error` column.
8. WHEN the Worker starts, THE Dead_Letter_Reconciler SHALL insert a Dead_Letter for each Job in the Event_Queue's failed state that has no Open_Dead_Letter for its event.
9. THE Event_Queue SHALL retain Jobs in the failed state until they are replayed.

### Requirement 7: Dead-letter replay

**User Story:** As an operator, I want to replay a dead-lettered event after fixing the cause, so that the event is processed without asking GitHub to redeliver it.

#### Acceptance Criteria

1. THE Replay_Endpoint SHALL accept HTTP POST requests at the path `/dlq/:id/replay`, where `id` is a Dead_Letter id.
2. IF the request lacks an `Authorization: Bearer <token>` header whose token equals the Admin_Token, THEN THE Replay_Endpoint SHALL respond with HTTP 401 and change no state.
3. THE Replay_Endpoint SHALL compare the supplied token to the Admin_Token using `crypto.timingSafeEqual` after confirming equal byte length.
4. IF the `DLQ_ADMIN_TOKEN` environment variable is missing or empty at startup, THEN THE API SHALL exit with a non-zero code and an error message naming the variable.
5. IF `id` is not a positive integer, THEN THE Replay_Endpoint SHALL respond with HTTP 400 and change no state.
6. IF no Dead_Letter exists with the given id, THEN THE Replay_Endpoint SHALL respond with HTTP 404 and change no state.
7. IF the Dead_Letter is not an Open_Dead_Letter, THEN THE Replay_Endpoint SHALL respond with HTTP 409 and change no state.
8. IF the Dead_Letter has a NULL `event_id`, THEN THE Replay_Endpoint SHALL respond with HTTP 409 and change no state.
9. WHEN the Replay_Endpoint replays an Open_Dead_Letter, THE Replay_Endpoint SHALL set the Dead_Letter's `replayed_at` to the current time.
10. WHEN the Replay_Endpoint replays an Open_Dead_Letter, THE Replay_Endpoint SHALL remove any existing Job with the event's Delivery_ID from the Event_Queue and add a new Job with the same Job_ID and a fresh budget of 5 Attempts.
11. WHEN the Replay_Endpoint replays an Open_Dead_Letter, THE Replay_Endpoint SHALL respond with HTTP 202 and a body containing `"status": "replayed"`, the Dead_Letter id, and the Delivery_ID.
12. WHEN two replay requests for the same Dead_Letter arrive concurrently, THE Replay_Endpoint SHALL replay the Dead_Letter once and respond with HTTP 409 to the other request.
13. IF Redis is unavailable during a replay, THEN THE Replay_Endpoint SHALL respond with HTTP 503 and leave the Dead_Letter as an Open_Dead_Letter.
14. THE API SHALL exclude the Admin_Token and the `Authorization` header value from all log output.

### Requirement 8: Configuration and secrets

**User Story:** As a developer, I want new settings documented with safe placeholders, so that I can run Week 2 locally without committing secrets.

#### Acceptance Criteria

1. THE API SHALL read the Redis connection string from the `REDIS_URL` environment variable.
2. IF the `REDIS_URL` environment variable is missing or empty at startup, THEN THE API SHALL exit with a non-zero code and an error message naming the variable.
3. THE Workspace SHALL document `REDIS_URL`, `DLQ_ADMIN_TOKEN`, `QUEUE_BACKOFF_DELAY_MS`, and `WORKER_CONCURRENCY` in `.env.example` with placeholder values only.
4. THE Workspace SHALL keep `.env` excluded from version control.
5. THE API SHALL report configuration errors without including any environment variable values in the message.
6. THE Worker SHALL report configuration errors without including any environment variable values in the message.

### Requirement 9: Unit tests

**User Story:** As a developer, I want fast tests for queue and worker logic, so that regressions are caught without Docker.

#### Acceptance Criteria

1. THE API SHALL include unit tests asserting that a new delivery and a repeated delivery each call the Enqueuer with Job_ID equal to the Delivery_ID.
2. THE API SHALL include a unit test asserting that an Enqueuer failure caused by Redis unavailability produces HTTP 503.
3. THE API SHALL include unit tests asserting HTTP 400 for Delivery_IDs with a colon, with only digits, and longer than 128 characters.
4. THE API SHALL include unit tests asserting the Replay_Endpoint returns HTTP 401, 400, 404, 409, 202, and 503 for the conditions in Requirement 7.
5. THE Worker SHALL include unit tests asserting that a Deployment_Event produces one deployment insert with the fields in Requirement 4.
6. THE Worker SHALL include unit tests asserting that a missing `deployment.sha` and a missing event row each produce a Permanent_Error.
7. THE Worker SHALL include a unit test asserting that a non-deployment event writes no rows.
8. THE Worker SHALL include unit tests asserting that a Dead_Letter `error` value is truncated to 2,000 characters and contains no stack trace.
9. THE API SHALL run its unit tests without requiring a running database or Redis instance.
10. THE Worker SHALL run its unit tests without requiring a running database or Redis instance.

### Requirement 10: Replay and chaos test

**User Story:** As a developer, I want proof that repeated deliveries and worker crashes never duplicate data, so that I can trust the ingestion pipeline.

#### Acceptance Criteria

1. THE Replay_Test SHALL start PostgreSQL with TimescaleDB and Redis in containers and apply `001_init.sql` and the Migration_Script.
2. THE Replay_Test SHALL run the API and the Worker as separate operating-system processes.
3. THE Replay_Test SHALL send one validly signed Deployment_Event with the same Delivery_ID to the Webhook_Endpoint 1,000 times.
4. WHILE the Replay_Test is sending deliveries, THE Replay_Test SHALL terminate the Worker process with SIGKILL at least 3 times and start a new Worker process after each termination.
5. THE Replay_Test SHALL terminate the Worker at least once while the Job is in BullMQ's active state.
6. WHEN all deliveries have been sent and the Event_Queue has no waiting, delayed, or active Jobs, THE Replay_Test SHALL assert exactly 1 row in `events` with the Delivery_ID.
7. WHEN all deliveries have been sent and the Event_Queue has no waiting, delayed, or active Jobs, THE Replay_Test SHALL assert exactly 1 row in `deployments` referencing that event.
8. WHEN all deliveries have been sent and the Event_Queue has no waiting, delayed, or active Jobs, THE Replay_Test SHALL assert 0 rows in `dead_letters`.
9. THE Replay_Test SHALL assert that exactly one delivery received HTTP 202 and every other delivery received HTTP 200 with `"status": "duplicate"`.
10. WHEN the Replay_Test sends a Deployment_Event without `deployment.sha`, THE Replay_Test SHALL assert exactly 1 Dead_Letter for that event after the Job reaches Final_Failure.
11. WHEN the Replay_Test replays that Dead_Letter through the Replay_Endpoint and the replayed Job reaches Final_Failure again, THE Replay_Test SHALL assert exactly 1 Open_Dead_Letter and exactly 1 replayed Dead_Letter for that event.
12. THE Workspace SHALL run the Replay_Test through a script separate from the unit tests, so `pnpm test` keeps running without Docker.
