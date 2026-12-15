# Implementation Plan: Week 2 Queue Processing

## Overview

Add the schema migration and config first, then the API producer side (delivery ID validation, enqueuer, service change), then the new worker package bottom-up (pure functions, processor, dead letters, wiring), then the replay endpoint, and finally the Docker-based replay and chaos test. Language: TypeScript (NestJS for the API, plain Node for the worker, Jest, fast-check, Testcontainers).

## Tasks

- [x] 1. Add schema migration and configuration
  - [x] 1.1 Write `infra/database/002_week2.sql`
    - In one transaction: `UNIQUE (event_id)` on `deployments` as `deployments_event_id_key`; `replayed_at TIMESTAMPTZ` on `dead_letters`; partial unique index `dead_letters_open_event_idx` on `dead_letters (event_id) WHERE replayed_at IS NULL`
    - Add a header comment noting that existing volumes need `down -v` or a manual `psql -f`
    - _Requirements: 1.1, 1.2, 1.3, 1.4_
  - [x] 1.2 Smoke-test the migration
    - `docker compose -f infra/docker-compose.yml --env-file .env down -v` then `up -d`; check `\d deployments` and `\d dead_letters` for the new constraint, column, and index
    - _Requirements: 1.5_
  - [x] 1.3 Extend API config in `src/config/env.ts`
    - Add `redisUrl` (`REDIS_URL`, required), `dlqAdminToken` (`DLQ_ADMIN_TOKEN`, required), `queueBackoffDelayMs` (`QUEUE_BACKOFF_DELAY_MS`, positive integer, default 1000)
    - Errors name the variable and never include values
    - Extend `test/env.spec.ts`: missing/empty `REDIS_URL` and `DLQ_ADMIN_TOKEN`, backoff default, non-numeric and zero backoff rejected, messages contain no values
    - _Requirements: 7.4, 8.1, 8.2, 8.5, 5.3_
  - [x] 1.4 Update `.env.example`
    - Add `REDIS_URL`, `QUEUE_BACKOFF_DELAY_MS`, `WORKER_CONCURRENCY`, and a placeholder `DLQ_ADMIN_TOKEN=replace-me-with-a-random-token` with a generation hint; mention `002_week2.sql` in the re-init comment
    - Confirm `git check-ignore .env` still prints `.env`
    - _Requirements: 8.3, 8.4_

- [x] 2. Implement the API producer side
  - [x] 2.1 Implement `src/webhooks/delivery-id.ts`
    - Export `isValidDeliveryId(id)`: `^[A-Za-z0-9_-]{1,128}$` and not all digits
    - _Requirements: 2.7, 2.8, 2.9_
  - [x] 2.2 Write property test for delivery ID validation
    - **Property 1: Delivery ID validation matches the job ID rules**
    - Generate strings from mixed alphabets (allowed chars, `:`, spaces, unicode, digits-only) and lengths 0–200; compare against an independent reference predicate
    - Examples: a GUID passes; `a:b`, `12345`, 129-char ID fail
    - **Validates: Requirements 2.7, 2.8, 2.9**
  - [x] 2.3 Implement queue constants, job options, and the enqueuer
    - `src/queue/queue.constants.ts`: `EVENTS_QUEUE = 'events'`, `MAX_ATTEMPTS = 5`, `BACKOFF_JITTER = 0.5`
    - `src/queue/job-options.ts`: `buildJobOptions(deliveryId, backoffDelayMs)` with `jobId`, `attempts: 5`, exponential backoff with jitter, `removeOnComplete: { age: 86400 }`, `removeOnFail: false`
    - `src/queue/enqueuer.ts`: abstract `Enqueuer { enqueue, replace }` and `BullMqEnqueuer` using `ioredis` with `enableOfflineQueue: false`, `maxRetriesPerRequest: 1`; `replace` returns `busy` for waiting/delayed/active/prioritized jobs, otherwise removes any existing job and adds a new one; closes queue and connection on shutdown
    - `src/queue/queue.module.ts`: provide `Enqueuer` via a factory that constructs the `Queue` (so test overrides create no Redis connection)
    - Add `bullmq` and `ioredis` to `apps/api` dependencies; run `pnpm install`
    - _Requirements: 2.1, 2.3, 2.4, 5.1, 5.2, 5.3, 6.9, 8.1_
  - [x] 2.4 Write job options unit test
    - `test/job-options.spec.ts`: asserts every field from 2.3 for a sample delivery ID and delay
    - _Requirements: 5.1, 5.2, 5.3, 6.9_
  - [x] 2.5 Wire enqueueing into the webhook path
    - `WebhooksService`: inject `Enqueuer`; after `store.insert` resolves, `await enqueuer.enqueue(deliveryId)` for both inserted and duplicate; any enqueue error → `ServiceUnavailableException('Queue unavailable')`
    - `WebhooksController`: after the header presence checks, reject invalid delivery IDs with 400 `Invalid X-GitHub-Delivery header` and log outcome `invalid_delivery_id`
    - `WebhooksModule` imports `QueueModule`
    - Add `test/fakes/in-memory-enqueuer.ts`: records calls, ignores adds for existing job IDs, can be set to throw
    - _Requirements: 2.1, 2.2, 2.5, 2.6, 2.7, 2.8, 2.9, 2.10_
  - [x] 2.6 Write property test for enqueue-per-delivery
    - **Property 2: Every ingest enqueues one job per delivery ID**
    - Extend `test/webhooks.service.spec.ts`; keep the Week 1 Property 5 test passing with the fake enqueuer
    - **Validates: Requirements 2.1, 2.2, 2.3, 2.4**
  - [x] 2.7 Write service and controller example tests
    - Service: call-order test that `enqueue` runs after `insert` resolves; failing enqueuer → 503 with message `Queue unavailable` and no Redis URL in it
    - Controller: update `testConfig` and override `Enqueuer`; existing 202/200/401/400/503 cases still pass; 400 and no stored event for colon, all-digit, and 129-char delivery IDs; 503 when the enqueuer throws
    - _Requirements: 2.5, 2.6, 2.10, 9.1, 9.2, 9.3, 9.9_

- [x] 3. Checkpoint: API unit tests pass
  - Run `pnpm --filter @devflow/api test` with Docker stopped; ensure all tests pass, ask the user if questions arise.

- [x] 4. Scaffold the worker and implement pure logic
  - [x] 4.1 Scaffold `@devflow/worker`
    - `package.json` (`"type": "commonjs"`, scripts `build`, `start`, `test`, `lint`, `test:e2e`); dependencies `bullmq`, `ioredis`, `pg`; dev dependencies `typescript`, `@types/node`, `@types/pg`, `jest`, `ts-jest`, `@types/jest`, `fast-check`, `testcontainers`, `@testcontainers/postgresql`, `@testcontainers/redis`
    - `tsconfig.json`, `tsconfig.build.json`, `jest.config.js` (roots `test/`), `jest.e2e.config.js` (roots `e2e/`, long timeout)
    - Run `pnpm install` at the root
    - _Requirements: 3.1_
  - [x] 4.2 Implement `src/config.ts`, `src/constants.ts`, `src/errors.ts`, `src/logger.ts`
    - `loadWorkerConfig(env)`: required `DATABASE_URL`, `REDIS_URL`; `WORKER_CONCURRENCY` default 1; `WORKER_LOCK_DURATION_MS` default 30000; `WORKER_POST_WRITE_DELAY_MS` default 0; `ConfigError` names the variable only
    - `EVENTS_QUEUE = 'events'`, `DEAD_LETTER_ERROR_MAX = 2000`; `PermanentError`
    - Logger writes `key=value` lines and never accepts payload objects
    - `test/config.spec.ts`: missing/empty required vars, concurrency default, invalid integers, no values in messages
    - _Requirements: 3.3, 3.5, 3.6, 8.6_
  - [x] 4.3 Implement `src/deployment.ts`
    - `toDeploymentRow(event)`: null for non-deployment; `PermanentError` when `deployment.sha` is not a non-empty string; `startedAt` from `deployment.created_at` when valid ISO 8601, else `occurredAt`; `status: 'created'`, `serviceId` and `finishedAt` null
    - _Requirements: 4.2, 4.3, 4.4, 4.5, 4.6, 4.9, 4.10_
  - [x] 4.4 Write property test for deployment mapping
    - **Property 3: Deployment mapping**
    - Generate event types, sha values (valid, empty, non-string, absent), and `created_at` values (valid ISO, invalid strings, non-strings)
    - **Validates: Requirements 4.2, 4.3, 4.4, 4.5, 4.6, 4.9, 4.10**
  - [x] 4.5 Implement `src/format-error.ts`
    - `formatDeadLetterError(err)`: message only, drop `^\s*at\s` lines, mask URL credentials as `scheme://***@`, truncate to 2,000 chars
    - _Requirements: 6.3, 6.7_
  - [x] 4.6 Write property test for error formatting
    - **Property 5: Dead-letter error text is bounded and has no stack frames**
    - Examples: 5,000-char message, `Error` with a stack, non-`Error` throw, `postgres://u:p@h/db` in a message
    - **Validates: Requirements 6.3, 6.7**

- [x] 5. Implement processing and dead letters
  - [x] 5.1 Implement repositories and `EventProcessor`
    - `src/repositories.ts`: `EventRepository.findByDeliveryId`, `DeploymentRepository.insertIfAbsent` (`ON CONFLICT (event_id) DO NOTHING`), `DeadLetterRepository.insertOpen` (`ON CONFLICT (event_id) WHERE replayed_at IS NULL DO NOTHING RETURNING id, event_id`) with Pg implementations, parameterized SQL only
    - `src/processor.ts`: load event, `PermanentError('event not found')` when missing, map via `toDeploymentRow`, insert when non-null, then optional post-write delay
    - In-memory fakes under `test/fakes/` modeling the UNIQUE and partial unique constraints
    - _Requirements: 4.1, 4.2, 4.7, 4.8, 4.11_
  - [x] 5.2 Write property test for processing idempotence
    - **Property 4: Processing is idempotent**
    - Examples: missing event → `PermanentError`; non-deployment event → no writes
    - **Validates: Requirements 4.1, 4.7**
  - [x] 5.3 Implement `DeadLetterWriter` and the reconciler
    - `src/dead-letter-writer.ts`: `write({ deliveryId, error, attempts, failedAt })` formats the error, calls `insertOpen`, and removes the job from the queue when the row's `event_id` is NULL
    - `src/reconciler.ts`: `reconcileFailedJobs(source, writer)` pages `getFailed` in batches of 100 using `failedReason`, `attemptsMade`, `finishedOn`
    - _Requirements: 6.1, 6.2, 6.3, 6.4, 6.5, 6.6, 6.8_
  - [x] 5.4 Write property test for dead-letter uniqueness and reconciliation
    - **Property 6: At most one open dead letter per event, and reconciliation covers every failed job**
    - Generate interleavings of handler writes, reconciler runs, and replay claims over a small set of jobs
    - Examples: `event_id`, `attempts`, `failed_at` set from inputs; NULL `event_id` when the event is missing and the job is removed
    - **Validates: Requirements 6.6, 6.8**
  - [x] 5.5 Implement `src/main.ts` wiring
    - Export `createJobHandler(processor)` that converts `PermanentError` to BullMQ `UnrecoverableError` and non-`Error` throws to `Error`
    - Create `IORedis` with `maxRetriesPerRequest: null`, `pg.Pool`, `Queue`, and `Worker` with `concurrency`, `lockDuration` and `stalledInterval` from config, `maxStalledCount: 5`
    - `failed` handler: write a dead letter only when `job.getState()` is `failed`; log and swallow handler errors
    - Run `reconcileFailedJobs` after the worker starts
    - SIGTERM/SIGINT: `worker.close()`, `queue.close()`, `connection.quit()`, `pool.end()`, exit 0; second signal exits 1
    - Config errors print the message and exit 1
    - _Requirements: 3.2, 3.3, 3.4, 3.5, 5.4, 5.5, 5.6, 6.1, 6.8_
  - [x] 5.6 Write job handler unit test
    - `PermanentError` → `UnrecoverableError` with the same message; other errors rethrown unchanged
    - _Requirements: 5.5, 9.6_

- [x] 6. Checkpoint: worker unit tests pass
  - Run `pnpm test` at the root with Docker stopped; ensure all API and worker tests pass, ask the user if questions arise.
  - _Requirements: 9.5, 9.6, 9.7, 9.8, 9.10_

- [x] 7. Implement the dead-letter replay endpoint
  - [x] 7.1 Implement admin token check and guard
    - `src/dlq/admin-token.ts`: `verifyAdminToken(header, token)` with `Bearer ` prefix, byte-length check, then `crypto.timingSafeEqual`
    - `src/dlq/admin-token.guard.ts`: `AdminTokenGuard` throws `UnauthorizedException`; never logs the header
    - _Requirements: 7.2, 7.3, 7.14_
  - [x] 7.2 Write property test for the admin token
    - **Property 7: Only the exact admin token is accepted**
    - Spy example: `timingSafeEqual` called for equal-length tokens only
    - **Validates: Requirements 7.2**
  - [x] 7.3 Implement dead-letter store, service, controller, and module
    - `src/dlq/dead-letter-store.ts`: abstract `DeadLetterStore { claim, unclaim }` and `PgDeadLetterStore` using the conditional `UPDATE ... FROM events ... WHERE replayed_at IS NULL RETURNING delivery_id`, then a follow-up `SELECT` to choose `not_found`, `already_replayed`, or `no_event`
    - `src/dlq/dlq.service.ts`: outcomes per the design table; unclaim on enqueuer error (503) or `busy` (409); DB connection errors → 503
    - `src/dlq/dlq.controller.ts`: `POST /dlq/:id/replay` behind `AdminTokenGuard`; `id` must match `^[1-9][0-9]{0,18}$` (400); 202 `{ status: 'replayed', deadLetterId, deliveryId }`; logs outcome, id, status only
    - `src/dlq/dlq.module.ts` imports `DatabaseModule` and `QueueModule`; add to `AppModule`
    - _Requirements: 7.1, 7.5, 7.6, 7.7, 7.8, 7.9, 7.10, 7.11, 7.12, 7.13, 7.14_
  - [x] 7.4 Write replay endpoint tests
    - `test/dlq.controller.spec.ts` with `InMemoryDeadLetterStore` and the fake enqueuer: 401 missing/wrong token; 400 for `abc`, `0`, `-1`; 404; 409 replayed; 409 NULL event; 202 body, `replayed_at` set, `replace` called with the delivery ID; 503 with dead letter still open; 409 on `busy` with dead letter still open; captured logs contain neither the token nor the header value
    - _Requirements: 7.1, 7.2, 7.5, 7.6, 7.7, 7.8, 7.9, 7.10, 7.11, 7.13, 7.14, 9.4_

- [x] 8. Checkpoint: all unit tests pass
  - Run `pnpm test` and `pnpm lint` at the root with Docker stopped; ensure everything passes, ask the user if questions arise.

- [x] 9. Write the replay and chaos test
  - [x] 9.1 Write e2e harness in `apps/worker/e2e/harness.ts`
    - Start TimescaleDB and Redis with Testcontainers; apply `001_init.sql` and `002_week2.sql`
    - Helpers to spawn and SIGKILL `node apps/api/dist/main.js` and `node apps/worker/dist/main.js` with container URLs, random secret and admin token, `QUEUE_BACKOFF_DELAY_MS=200`, `WORKER_LOCK_DURATION_MS=2000`, configurable `WORKER_POST_WRITE_DELAY_MS`
    - Helpers to sign webhooks, wait for API readiness, read job state through a BullMQ `Queue('events')`, and wait until no waiting/delayed/active jobs remain
    - Add root script `"test:e2e": "pnpm -r --if-present run test:e2e"`; the worker's `test:e2e` builds the workspace first
    - _Requirements: 1.5, 10.1, 10.2, 10.12_
  - [x] 9.2 Write the 1,000-delivery replay scenario in `apps/worker/e2e/replay.e2e.ts`
    - Send delivery 1; poll until the job is `active`; SIGKILL and restart the worker
    - Send the remaining 999 in concurrent batches of 50; SIGKILL and restart after batches 6 and 13
    - Start a final worker with no post-write delay; wait for the queue to drain
    - Assert 1 `events` row, 1 `deployments` row for it, 0 `dead_letters`, exactly one 202 and 999 × 200 `duplicate`, and the job exists under the `events` queue
    - _Requirements: 3.2, 5.6, 10.3, 10.4, 10.5, 10.6, 10.7, 10.8, 10.9_
  - [x] 9.3 Write the dead-letter and replay scenario
    - Send a `deployment` webhook without `deployment.sha`; wait for `failed`; assert 1 dead letter with `attempts = 1`
    - Replay with the admin token (202); wait for `failed` again; assert 1 open and 1 replayed dead letter for the event
    - Send two concurrent replays of the new open dead letter; assert one 202 and one 409
    - _Requirements: 5.5, 6.1, 6.2, 7.10, 7.12, 10.10, 10.11_
  - [x] 9.4 Write a retry-with-backoff integration check
    - Stop the database container briefly while a job is active; assert the job is retried and completes after the database returns, with no dead letter
    - _Requirements: 5.4_
  - [x] 9.5 Write a graceful shutdown check
    - Send SIGTERM to a worker with an active job; assert the job completes and the process exits with code 0
    - _Requirements: 3.4_

- [x] 10. Final checkpoint and pre-commit safety checks
  - Run `pnpm test` (Docker stopped) and `pnpm test:e2e` (Docker running); ensure all tests pass, ask the user if questions arise
  - Before any commit, run `git ls-files` and `git grep -n -i -E "secret|token|password|api[_-]?key|PRIVATE KEY"` and show the user the results; confirm `.env` is not tracked and `.env.example` holds placeholders only
  - Do not run `git push` without the user's approval; never force-push
  - _Requirements: 8.3, 8.4_

## Notes

- Tasks marked `*` are optional. The property tests (2.2, 2.6, 4.4, 4.6, 5.2, 5.4, 7.2) are required because they cover the duplicate and dead-letter logic across generated inputs.
- Every property test uses `fast-check` with `{ numRuns: 100 }` and a tag comment of the form `// Feature: week2-queue-processing, Property <number>: <title>`.
- `WORKER_POST_WRITE_DELAY_MS` and `WORKER_LOCK_DURATION_MS` exist for the replay test and stay at their defaults in normal use.
- The replay test needs Docker Desktop on Windows; `pnpm test` never does.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1", "1.3", "1.4", "2.1", "4.1"] },
    { "id": 1, "tasks": ["1.2", "2.2", "2.3", "4.2", "4.3", "4.5"] },
    { "id": 2, "tasks": ["2.4", "2.5", "4.4", "4.6", "5.1", "7.1"] },
    { "id": 3, "tasks": ["2.6", "2.7", "5.2", "5.3", "7.2", "7.3"] },
    { "id": 4, "tasks": ["3", "5.4", "5.5", "7.4"] },
    { "id": 5, "tasks": ["5.6"] },
    { "id": 6, "tasks": ["6"] },
    { "id": 7, "tasks": ["8"] },
    { "id": 8, "tasks": ["9.1"] },
    { "id": 9, "tasks": ["9.2", "9.3", "9.4", "9.5"] },
    { "id": 10, "tasks": ["10"] }
  ]
}
```
