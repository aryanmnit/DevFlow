# Design Document: Week 2 Queue Processing

## Overview

Week 2 puts a BullMQ queue between webhook ingestion and event processing. The API keeps its Week 1 contract (signature check, one `events` row per delivery, 202/200 responses) and adds one step: after the event transaction commits, it adds a job to the `events` queue with `jobId = deliveryId`. A new `apps/worker` process consumes the queue, writes a `deployments` row for `deployment` events, retries failures, and records final failures in `dead_letters`. Operators replay dead letters with `POST /dlq/:id/replay`.

Exactly-once *effects* come from three layers, not from exactly-once *delivery*:

1. `events.delivery_id` UNIQUE (Week 1) stops duplicate event rows.
2. `jobId = deliveryId` stops duplicate jobs while the job exists in Redis.
3. `deployments.event_id` UNIQUE (new) makes the worker's write idempotent, so a job that runs twice (stalled after a crash, or re-added after its completed record was pruned) still produces one row.

### Key decisions

| Decision | Choice | Reason |
|---|---|---|
| Enqueue on duplicate deliveries | Yes, same `jobId` | Closes the gap where the API crashes or Redis is down after the event commit. GitHub's redelivery then enqueues the job. BullMQ ignores the add if the job exists. |
| Job payload | `{ deliveryId }` only | The worker reads the event from Postgres. No payload data is copied into Redis. |
| Redis unavailable at enqueue | 503 with fixed message | GitHub redelivers; the redelivery is a duplicate, which enqueues again (decision 1). |
| Producer connection | `enableOfflineQueue: false` | `queue.add` fails fast instead of buffering in memory while Redis is down. |
| Retry policy | `attempts: 5`, `backoff: { type: 'exponential', delay: QUEUE_BACKOFF_DELAY_MS, jitter: 0.5 }` | BullMQ's built-in exponential backoff supports a `jitter` fraction between 0 and 1 ([BullMQ docs](https://docs.bullmq.io/guide/retrying-failing-jobs)). With a 1 s base the retry delays fall in 0.5–1 s, 1–2 s, 2–4 s, 4–8 s. |
| Permanent errors | Thrown as BullMQ `UnrecoverableError` | Skips the remaining attempts; a bad payload never succeeds on retry. |
| Delivery ID validation | `^[A-Za-z0-9_-]{1,128}$` and not all digits | BullMQ rejects custom job IDs that are integers or contain `:` ([BullMQ Job Ids](https://docs.bullmq.io/guide/jobs/job-ids)). GitHub delivery IDs are GUIDs. |
| Where dead letters are written | Worker `failed` event + startup reconciler | The event handler covers the normal path. The reconciler covers a worker crash between BullMQ marking the job failed and the row being written, and stalled-limit failures. |
| Dead-letter uniqueness | Partial unique index on `event_id WHERE replayed_at IS NULL` | `INSERT ... ON CONFLICT DO NOTHING` makes the handler and reconciler safe to run any number of times. |
| Replay mechanics | Claim row with conditional `UPDATE`, then remove the failed job and add a new one with the same `jobId` | Re-adding an existing `jobId` is a no-op, so the old failed job must be removed first. The new job gets a fresh 5-attempt budget. The conditional `UPDATE` serializes concurrent replays. |
| Replay auth | Bearer `DLQ_ADMIN_TOKEN`, constant-time compare | The endpoint mutates queue state. Week 7 replaces this with JWT and roles. |
| Worker framework | Plain TypeScript, no NestJS | The worker has no HTTP surface. BullMQ `Worker` plus `pg` is enough. |
| Queue name shared between packages | Constant `'events'` defined in each package, checked by the replay test | Avoids a new shared package for one string. |

## Architecture

```mermaid
flowchart LR
  GH[GitHub] -->|POST /webhooks/github| C[WebhooksController]
  C --> S[WebhooksService]
  S -->|1. insert, ON CONFLICT DO NOTHING| PG[(PostgreSQL)]
  S -->|2. add jobId=deliveryId| R[(Redis: queue 'events')]
  R --> W[Worker]
  W -->|load event by delivery_id| PG
  W -->|deployment: INSERT ... ON CONFLICT DO NOTHING| PG
  W -->|final failure: INSERT dead_letters ON CONFLICT DO NOTHING| PG
  OP[Operator] -->|POST /dlq/:id/replay + Bearer token| D[DlqController]
  D -->|claim: UPDATE ... WHERE replayed_at IS NULL| PG
  D -->|remove failed job, add new job| R
```

### Job lifecycle

```mermaid
stateDiagram-v2
  [*] --> waiting: add(jobId=deliveryId)
  waiting --> active: worker picks up
  active --> completed: processed
  active --> delayed: retryable error, attempts < 5
  delayed --> waiting: backoff elapsed
  active --> waiting: worker killed, lock expires (stalled)
  active --> failed: 5th attempt fails / UnrecoverableError / stalled limit
  failed --> [*]: dead_letters row written
  completed --> [*]: pruned after 24 h
```

### Ingestion sequence

```mermaid
sequenceDiagram
  participant GH as GitHub
  participant API
  participant DB as Postgres
  participant Q as Redis queue
  GH->>API: POST /webhooks/github
  API->>API: verify signature, headers, delivery ID format, JSON
  API->>DB: BEGIN; upsert repo; INSERT event ON CONFLICT DO NOTHING; COMMIT
  API->>Q: add('event', {deliveryId}, {jobId: deliveryId, ...})
  alt Redis error
    API-->>GH: 503 Queue unavailable
  else inserted
    API-->>GH: 202 accepted
  else duplicate
    API-->>GH: 200 duplicate
  end
```

## Components and Interfaces

### Database: `infra/database/002_week2.sql`

Runs after `001_init.sql` because `docker-entrypoint-initdb.d` executes files in name order.

```sql
BEGIN;
ALTER TABLE deployments ADD CONSTRAINT deployments_event_id_key UNIQUE (event_id);
ALTER TABLE dead_letters ADD COLUMN replayed_at TIMESTAMPTZ;
CREATE UNIQUE INDEX dead_letters_open_event_idx
  ON dead_letters (event_id) WHERE replayed_at IS NULL;
COMMIT;
```

Existing local volumes must be recreated (`down -v`) or the script run manually with `psql`. The README section in `.env.example` comments is updated to say so.

### API (`apps/api`)

New and changed files:

```text
src/
  config/env.ts                 + redisUrl, dlqAdminToken, queueBackoffDelayMs
  queue/
    queue.constants.ts          EVENTS_QUEUE = 'events', MAX_ATTEMPTS = 5, BACKOFF_JITTER = 0.5
    job-options.ts              buildJobOptions(deliveryId, backoffDelayMs)
    enqueuer.ts                 abstract Enqueuer, BullMqEnqueuer
    queue.module.ts             provides Enqueuer (creates Queue + ioredis inside the factory)
  webhooks/
    delivery-id.ts              isValidDeliveryId(id)
    webhooks.controller.ts      + delivery ID format check (400)
    webhooks.service.ts         + enqueue after insert, Redis errors -> 503
    webhooks.module.ts          + imports QueueModule
  dlq/
    admin-token.ts              verifyAdminToken(header, token)
    admin-token.guard.ts        AdminTokenGuard (401)
    dead-letter-store.ts        abstract DeadLetterStore, PgDeadLetterStore
    dlq.service.ts              DlqService.replay(id)
    dlq.controller.ts           POST /dlq/:id/replay
    dlq.module.ts
  app.module.ts                 + DlqModule
```

#### Config

```ts
export interface AppConfig {
  port: number;
  databaseUrl: string;
  webhookSecret: string;
  redisUrl: string;            // REDIS_URL, required
  dlqAdminToken: string;       // DLQ_ADMIN_TOKEN, required
  queueBackoffDelayMs: number; // QUEUE_BACKOFF_DELAY_MS, positive integer, default 1000
}
```

`loadConfig` keeps throwing `ConfigError(variable, reason)`, which names the variable and never the value. `main.ts` already catches it and exits with code 1.

#### Delivery ID validation

```ts
const DELIVERY_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
export function isValidDeliveryId(id: string): boolean {
  return DELIVERY_ID_PATTERN.test(id) && !/^\d+$/.test(id);
}
```

The controller order becomes: signature (401) → delivery and event headers present (400) → `isValidDeliveryId` (400, outcome `invalid_delivery_id`) → JSON parse (400) → `service.ingest`. The check runs before any storage, so invalid IDs store nothing.

#### Job options

```ts
export function buildJobOptions(deliveryId: string, backoffDelayMs: number): JobsOptions {
  return {
    jobId: deliveryId,
    attempts: MAX_ATTEMPTS,                       // 5
    backoff: { type: 'exponential', delay: backoffDelayMs, jitter: BACKOFF_JITTER },
    removeOnComplete: { age: 24 * 60 * 60 },      // seconds
    removeOnFail: false,                          // kept until replayed (Req 6.9)
  };
}
```

#### Enqueuer

```ts
export abstract class Enqueuer {
  /** Adds the job; a no-op in BullMQ when a job with this id already exists. */
  abstract enqueue(deliveryId: string): Promise<void>;
  /** Removes any existing job with this id, then adds a fresh one. Used by replay. */
  abstract replace(deliveryId: string): Promise<ReplaceResult>;
}
export type ReplaceResult = { status: 'queued' } | { status: 'busy'; state: string };
```

`BullMqEnqueuer` holds one `Queue(EVENTS_QUEUE, { connection })`, where `connection` is an `ioredis` client created from `redisUrl` with `enableOfflineQueue: false` and `maxRetriesPerRequest: 1`. It closes the queue and connection in `onApplicationShutdown`.

`replace(deliveryId)`:

1. `job = await queue.getJob(deliveryId)`.
2. If `job` exists and its state is `waiting`, `delayed`, `active`, or `prioritized`, return `{ status: 'busy', state }`. The event is already queued, so the service returns 409.
3. If `job` exists (state `failed` or `completed`), `await job.remove()`.
4. `await queue.add('event', { deliveryId }, buildJobOptions(...))`.

`QueueModule` provides `Enqueuer` with a factory that constructs the `Queue`. Tests override `Enqueuer`, so no Redis connection is created in unit tests (Req 9.9).

#### WebhooksService change

```ts
async ingest(deliveryId, eventType, payload): Promise<IngestResult> {
  // ... Week 1 normalize + store.insert (DB errors -> 503 'Database unavailable')
  try {
    await this.enqueuer.enqueue(deliveryId);
  } catch {
    // Fixed message: the error may contain the Redis URL.
    throw new ServiceUnavailableException('Queue unavailable');
  }
  return inserted ? { status: 'accepted', deliveryId } : { status: 'duplicate', deliveryId };
}
```

`store.insert` resolves only after `COMMIT`, so awaiting it before `enqueue` satisfies Req 2.5. Every enqueue error maps to 503 because all of them (connection loss, Redis timeouts) are transient from GitHub's point of view, and GitHub retries 5xx responses.

#### Replay endpoint

`AdminTokenGuard` runs before the handler, so auth failures return 401 before `id` is parsed.

```ts
export function verifyAdminToken(header: string | undefined, token: string): boolean {
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
  const supplied = Buffer.from(header.slice(7), 'utf8');
  const expected = Buffer.from(token, 'utf8');
  if (supplied.length !== expected.length) return false;
  return crypto.timingSafeEqual(supplied, expected);
}
```

`DlqController.replay(@Param('id') raw)`: if `raw` does not match `^[1-9][0-9]{0,18}$` return 400. Otherwise call `DlqService.replay(BigInt-safe string id)`.

`DeadLetterStore`:

```ts
export type ClaimResult =
  | { status: 'claimed'; deliveryId: string }
  | { status: 'not_found' }
  | { status: 'already_replayed' }
  | { status: 'no_event' };

export abstract class DeadLetterStore {
  abstract claim(id: string, now: Date): Promise<ClaimResult>;
  abstract unclaim(id: string): Promise<void>;
}
```

`PgDeadLetterStore.claim` runs one conditional update; only if it returns no row does it read the row to pick the reason:

```sql
UPDATE dead_letters d SET replayed_at = $2
FROM events e
WHERE d.id = $1 AND d.replayed_at IS NULL AND d.event_id = e.id
RETURNING e.delivery_id;

-- only when the UPDATE matched nothing:
SELECT event_id, replayed_at FROM dead_letters WHERE id = $1;
```

Under concurrent requests Postgres row locking lets exactly one `UPDATE` match (Req 7.12). `unclaim` runs `UPDATE dead_letters SET replayed_at = NULL WHERE id = $1`.

`DlqService.replay(id)`:

| Step | Outcome | HTTP |
|---|---|---|
| `claim` → `not_found` | | 404 |
| `claim` → `already_replayed` or `no_event` | | 409 |
| `enqueuer.replace` throws | `unclaim`, then 503 `Queue unavailable` | 503 |
| `enqueuer.replace` → `busy` | `unclaim`, then 409 `Event already queued` | 409 |
| `enqueuer.replace` → `queued` | `{ status: 'replayed', deadLetterId, deliveryId }` | 202 |

Database connection errors in `claim` map to 503 using the Week 1 `isConnectionError`. Logs record `outcome`, dead-letter id, and status only. The `Authorization` header is never logged (Req 7.14).

### Worker (`apps/worker`)

```text
apps/worker/
  package.json        build, start, test, lint, test:e2e
  tsconfig.json       extends ../../tsconfig.base.json, commonjs
  jest.config.js      roots: test/
  jest.e2e.config.js  roots: e2e/, testTimeout 600000
  src/
    config.ts           loadWorkerConfig(env)
    constants.ts        EVENTS_QUEUE = 'events', DEAD_LETTER_ERROR_MAX = 2000
    errors.ts           PermanentError
    deployment.ts       toDeploymentRow(event) (pure)
    format-error.ts     formatDeadLetterError(err) (pure)
    repositories.ts     EventRepository, DeploymentRepository, DeadLetterRepository + Pg implementations
    processor.ts        EventProcessor
    dead-letter-writer.ts DeadLetterWriter
    reconciler.ts       reconcileFailedJobs(source, writer)
    logger.ts           minimal structured logger (key=value lines)
    main.ts             wiring, BullMQ Worker, signal handling
  test/                 unit tests with in-memory fakes
  e2e/replay.e2e.ts     Replay_Test
```

Dependencies: `bullmq`, `ioredis`, `pg`. Dev: `typescript`, `@types/node`, `@types/pg`, `jest`, `ts-jest`, `@types/jest`, `fast-check`, `testcontainers`, `@testcontainers/postgresql`, `@testcontainers/redis`.

#### Config

```ts
export interface WorkerConfig {
  databaseUrl: string;          // DATABASE_URL, required
  redisUrl: string;             // REDIS_URL, required
  concurrency: number;          // WORKER_CONCURRENCY, positive int, default 1
  lockDurationMs: number;       // WORKER_LOCK_DURATION_MS, default 30000; also used as stalledInterval
  postWriteDelayMs: number;     // WORKER_POST_WRITE_DELAY_MS, default 0; test-only
}
```

`WORKER_POST_WRITE_DELAY_MS` pauses an Attempt after its database write and before it returns. It is 0 in normal use. The Replay_Test sets it so the job stays `active` long enough to kill the worker after the deployment row exists but before BullMQ records completion, which is the case that exercises idempotent reprocessing. `WORKER_LOCK_DURATION_MS` is lowered in the test so stalled jobs are recovered within seconds.

Config errors throw a `ConfigError` that names the variable only; `main.ts` prints it and exits 1.

#### Deployment mapping (pure)

```ts
export interface StoredEvent {
  id: string; deliveryId: string; type: string; occurredAt: Date; payload: unknown;
}
export interface DeploymentRow {
  eventId: string; sha: string; status: 'created';
  startedAt: Date; serviceId: null; finishedAt: null;
}
const ISO_8601 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

/** Returns null for non-deployment events. Throws PermanentError for invalid deployment payloads. */
export function toDeploymentRow(event: StoredEvent): DeploymentRow | null;
```

- `type !== 'deployment'` → `null`.
- `payload.deployment.sha` not a non-empty string → `PermanentError('deployment.sha missing')`.
- `startedAt` = `new Date(created_at)` when `created_at` is a string matching `ISO_8601` and `Date.parse` is finite; otherwise `occurredAt`.

#### EventProcessor

```ts
export class EventProcessor {
  constructor(
    private readonly events: EventRepository,        // findByDeliveryId(id): Promise<StoredEvent | null>
    private readonly deployments: DeploymentRepository, // insertIfAbsent(row): Promise<void>
    private readonly postWriteDelayMs = 0,
  ) {}

  async process(deliveryId: string): Promise<void> {
    const event = await this.events.findByDeliveryId(deliveryId);
    if (!event) throw new PermanentError('event not found');
    const row = toDeploymentRow(event);
    if (row) await this.deployments.insertIfAbsent(row);
    if (this.postWriteDelayMs > 0) await sleep(this.postWriteDelayMs);
  }
}
```

`PgDeploymentRepository.insertIfAbsent`:

```sql
INSERT INTO deployments (event_id, service_id, sha, status, started_at, finished_at)
VALUES ($1, NULL, $2, 'created', $3, NULL)
ON CONFLICT (event_id) DO NOTHING
```

#### BullMQ wiring (`main.ts`)

```ts
const connection = new IORedis(config.redisUrl, { maxRetriesPerRequest: null }); // required by BullMQ workers
const worker = new Worker<{ deliveryId: string }>(
  EVENTS_QUEUE,
  async (job) => {
    try {
      await processor.process(job.data.deliveryId);
    } catch (err) {
      if (err instanceof PermanentError) throw new UnrecoverableError(err.message);
      throw err instanceof Error ? err : new Error('Non-error thrown');
    }
  },
  {
    connection,
    concurrency: config.concurrency,
    lockDuration: config.lockDurationMs,
    stalledInterval: config.lockDurationMs,
    maxStalledCount: 5,
  },
);
worker.on('failed', (job, err) => void onFailed(job, err));
await reconcileFailedJobs(queue, writer);   // Req 6.8, after worker creation
```

`maxStalledCount: 5` keeps a job alive through several worker crashes (BullMQ's default of 1 would fail the job on the second stall, and the Replay_Test kills the worker at least 3 times).

`onFailed(job, err)`: if `job` is undefined, return. Read `await job.getState()`; if it is not `failed`, the attempt will be retried, so return. Otherwise call `writer.write({ deliveryId: job.id, error: err, attempts: job.attemptsMade, failedAt: new Date(job.finishedOn ?? Date.now()) })`. Errors inside `onFailed` are logged and swallowed; the reconciler catches the miss on the next start.

Shutdown: on `SIGTERM`/`SIGINT`, `await worker.close()` (waits for active jobs), then `queue.close()`, `connection.quit()`, `pool.end()`, `process.exit(0)`. A second signal exits immediately with code 1.

#### Dead letters

```ts
export function formatDeadLetterError(err: unknown): string;
```

- Take `err.message` when `err` is an `Error` with a string message, else `'Unknown error'`.
- Drop lines matching `/^\s*at\s/` (stack frames).
- Replace URL credentials `scheme://user:pass@` with `scheme://***@`.
- Truncate to 2,000 characters.

The function never reads `err.stack` or any payload, so the stored text contains neither (Req 6.7).

`DeadLetterWriter.write({ deliveryId, error, attempts, failedAt })` calls `DeadLetterRepository.insertOpen`:

```sql
INSERT INTO dead_letters (event_id, error, attempts, failed_at)
VALUES ((SELECT id FROM events WHERE delivery_id = $1), $2, $3, $4)
ON CONFLICT (event_id) WHERE replayed_at IS NULL DO NOTHING
RETURNING id, event_id
```

When the inserted row has `event_id = NULL` (no event for the job), the writer also removes the job from Redis. The partial unique index does not cover NULL, so without the removal every reconciler run would insert another row for the same job. Such a dead letter cannot be replayed anyway (Req 7.8).

`reconcileFailedJobs(source, writer)` pages through `queue.getFailed(start, start + 99)` and calls `writer.write` for each job using `job.failedReason`, `job.attemptsMade`, and `job.finishedOn`. `ON CONFLICT DO NOTHING` makes it idempotent.

## Data Models

### Schema delta

| Table | Change |
|---|---|
| `deployments` | `UNIQUE (event_id)` as `deployments_event_id_key` |
| `dead_letters` | `replayed_at TIMESTAMPTZ NULL`; partial unique index `dead_letters_open_event_idx` on `(event_id) WHERE replayed_at IS NULL` |

### Redis

| Key / object | Content |
|---|---|
| Queue `events` | BullMQ keys under `bull:events:*` |
| Job id | Delivery ID |
| Job name | `event` |
| Job data | `{ "deliveryId": string }` |
| Completed jobs | Removed after 24 h |
| Failed jobs | Kept until replay removes them |

### Environment variables (added to `.env.example`, placeholders only)

```dotenv
# --- Queue ---
REDIS_URL=redis://localhost:6379
QUEUE_BACKOFF_DELAY_MS=1000

# --- Worker ---
WORKER_CONCURRENCY=1

# --- DLQ admin (until Week 7 auth) ---
# Placeholder only. Generate a real token (e.g. `openssl rand -hex 32`).
DLQ_ADMIN_TOKEN=replace-me-with-a-random-token
```

`WORKER_LOCK_DURATION_MS` and `WORKER_POST_WRITE_DELAY_MS` are left out of `.env.example` because only the Replay_Test sets them.

## Error Handling

| Where | Condition | Behavior |
|---|---|---|
| Webhook | Delivery ID fails `isValidDeliveryId` | 400 `Invalid X-GitHub-Delivery header`; nothing stored |
| Webhook | DB connection error | 503 `Database unavailable` (Week 1) |
| Webhook | `enqueue` throws | 503 `Queue unavailable`; event row stays; GitHub redelivery re-enqueues |
| Worker | Event row missing | `PermanentError` → `UnrecoverableError` → failed → dead letter with NULL `event_id`; job removed |
| Worker | `deployment.sha` missing or empty | `PermanentError` → dead letter after 1 attempt |
| Worker | DB error during an Attempt | Retryable; exponential backoff with jitter; dead letter after attempt 5 |
| Worker | Process killed mid-Attempt | Lock expires; BullMQ moves the job back to waiting; next Attempt re-runs the idempotent insert |
| Worker | Stalled more than 5 times | BullMQ fails the job; `failed` handler or reconciler writes the dead letter |
| Worker | `onFailed` handler throws | Logged; reconciler writes the row on the next start |
| Worker | Missing `DATABASE_URL` or `REDIS_URL` | Message names the variable; exit 1 |
| Replay | Missing or wrong bearer token | 401, nothing changed |
| Replay | Bad `id` / unknown / replayed / NULL event | 400 / 404 / 409 / 409 |
| Replay | Job for the event already waiting, delayed, or active | Unclaim; 409 `Event already queued` |
| Replay | Redis error | Unclaim; 503 `Queue unavailable`; dead letter stays open |

Error messages returned to clients and written to logs are fixed strings. Underlying error text, which may contain connection URLs, is never echoed.

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system: a formal statement about what the system should do. Properties connect human-readable specifications with machine-verifiable correctness guarantees.*

All property-based tests use `fast-check` with `{ numRuns: 100 }` and a tag comment of the form `// Feature: week2-queue-processing, Property <number>: <title>`.

### Property 1: Delivery ID validation matches the job ID rules

*For any* string `s`, `isValidDeliveryId(s)` returns true if and only if `s` has 1–128 characters, every character is in `A-Z`, `a-z`, `0-9`, `-`, or `_`, and `s` contains at least one non-digit character.

**Validates: Requirements 2.7, 2.8, 2.9**

### Property 2: Every ingest enqueues one job per delivery ID

*For any* sequence of deliveries drawn from a small pool of delivery IDs, `WebhooksService.ingest` calls `Enqueuer.enqueue` once per call with that call's delivery ID, and a fake queue that ignores adds for existing job IDs ends with exactly one job per distinct delivery ID, each with data equal to `{ deliveryId }`.

**Validates: Requirements 2.1, 2.2, 2.3, 2.4**

### Property 3: Deployment mapping

*For any* stored event, `toDeploymentRow` returns null when the type is not `deployment`. When the type is `deployment` and `deployment.sha` is a non-empty string, it returns a row with `eventId` equal to the event id, `sha` equal to `deployment.sha`, `status` equal to `created`, `serviceId` and `finishedAt` NULL, and `startedAt` equal to `deployment.created_at` when that is a valid ISO 8601 timestamp and to `occurredAt` otherwise. When the type is `deployment` and `deployment.sha` is missing, empty, or not a string, it throws `PermanentError`.

**Validates: Requirements 4.2, 4.3, 4.4, 4.5, 4.6, 4.9, 4.10**

### Property 4: Processing is idempotent

*For any* stored event and any number of `process` calls n ≥ 1 for its delivery ID, an in-memory deployment repository that models the UNIQUE `event_id` constraint holds at most one row for the event, the row equals the one written by the first call, and every call resolves without error.

**Validates: Requirements 4.1, 4.7**

### Property 5: Dead-letter error text is bounded and has no stack frames

*For any* thrown value, `formatDeadLetterError` returns a string of at most 2,000 characters with no line matching `/^\s*at\s/`. When the value is an `Error` whose message is a single line without URL credentials, the result is a prefix of that message.

**Validates: Requirements 6.3, 6.7**

### Property 6: At most one open dead letter per event, and reconciliation covers every failed job

*For any* interleaving of `failed`-handler writes, reconciler runs, and replay claims over a set of failed jobs, an in-memory dead-letter repository that models the partial unique index never holds two open dead letters for the same event, and after a final reconciler run every failed job whose event exists has exactly one open dead letter.

**Validates: Requirements 6.6, 6.8**

### Property 7: Only the exact admin token is accepted

*For any* admin token `t` and any header value `h`, `verifyAdminToken(h, t)` returns true if and only if `h` equals `'Bearer ' + t`.

**Validates: Requirements 7.2**

## Testing Strategy

### Unit tests (no Docker; `pnpm test`)

API (Jest, `@nestjs/testing`, `supertest`, `fast-check`):

- `delivery-id.property.spec.ts`: Property 1, plus examples: a GUID passes; `a:b`, `12345`, and a 129-character ID fail.
- `webhooks.service.spec.ts`: Property 2 with `InMemoryEnqueuer`; call-order test that `enqueue` runs after `insert` resolves (Req 2.5); enqueuer throwing → `ServiceUnavailableException('Queue unavailable')` (Req 2.6). The Week 1 Property 5 test keeps passing with the fake enqueuer added.
- `webhooks.controller.spec.ts`: update `testConfig` with the new fields and override `Enqueuer`. Existing 202/200/401/400/503 cases stay green (Req 2.10). New: 400 for colon, all-digit, and 129-character delivery IDs with no stored event; 503 when the enqueuer fails.
- `job-options.spec.ts`: `attempts: 5`, exponential backoff, `jitter: 0.5`, configured delay, `removeOnFail: false`, `jobId` equals the delivery ID (Req 5.1–5.3, 6.9).
- `admin-token.property.spec.ts`: Property 7; spy shows `timingSafeEqual` is called only for equal-length tokens (Req 7.3).
- `dlq.controller.spec.ts` with `InMemoryDeadLetterStore` and a fake enqueuer: 401 without or with a wrong token, 400 for `abc`, `0`, `-1`; 404 unknown; 409 replayed; 409 NULL event; 202 body and `replayed_at` set; `replace` called with the delivery ID; 503 on enqueuer failure with the dead letter still open; 409 when `replace` reports `busy`; logger output contains neither the token nor the `Authorization` value (Req 7.1–7.14, 9.4).
- `env.spec.ts`: missing `REDIS_URL` and `DLQ_ADMIN_TOKEN` name the variable without values; `QUEUE_BACKOFF_DELAY_MS` default and invalid values (Req 7.4, 8.1, 8.2, 8.5).

Worker (Jest, `fast-check`):

- `deployment.property.spec.ts`: Property 3.
- `processor.property.spec.ts`: Property 4; examples for a missing event (`PermanentError`) and a non-deployment event (no writes) (Req 4.11, 9.6, 9.7).
- `format-error.property.spec.ts`: Property 5; examples for a 5,000-character message, an error with a stack, a non-`Error` throw, and a `postgres://u:p@h` URL.
- `dead-letter.property.spec.ts`: Property 6 with in-memory repository and fake failed-job source; examples for `event_id`, `attempts`, `failed_at`, and NULL `event_id` with job removal (Req 6.1–6.5).
- `config.spec.ts`: missing `DATABASE_URL`/`REDIS_URL` name the variable without values; `WORKER_CONCURRENCY` defaults to 1 (Req 3.3, 3.5, 8.6).
- `main` wiring: a test that `PermanentError` thrown by the processor reaches BullMQ as `UnrecoverableError` (Req 5.5), by extracting the job handler into an exported `createJobHandler(processor)`.

### Replay and chaos test (Docker; `pnpm test:e2e`)

`apps/worker/e2e/replay.e2e.ts` (Req 10):

1. Start `timescale/timescaledb:latest-pg16` and `redis:7` with Testcontainers. Apply `001_init.sql` then `002_week2.sql` (Req 1.5, 10.1).
2. `pnpm -r build` runs before the suite. Spawn `node apps/api/dist/main.js` and `node apps/worker/dist/main.js` as child processes with container URLs, a random webhook secret and admin token, `QUEUE_BACKOFF_DELAY_MS=200`, `WORKER_LOCK_DURATION_MS=2000`, and `WORKER_POST_WRITE_DELAY_MS=3000` (Req 10.2).
3. Send delivery 1 of a signed `deployment` webhook. Poll `queue.getJob(deliveryId)` until its state is `active`, then `child.kill('SIGKILL')` and start a new worker (Req 10.5).
4. Send the remaining 999 deliveries in concurrent batches of 50. After batches 6 and 13, SIGKILL the worker and start a new one, for at least 3 kills in total (Req 10.3, 10.4).
5. Start a final worker with `WORKER_POST_WRITE_DELAY_MS=0` and wait until the queue has no waiting, delayed, or active jobs.
6. Assert 1 `events` row, 1 `deployments` row for it, 0 `dead_letters` rows, exactly one 202, and 999 × 200 `duplicate` (Req 10.6–10.9).
7. Dead-letter scenario: send a `deployment` webhook without `deployment.sha`; wait for the job to be `failed`; assert 1 dead letter with `attempts = 1`. Replay it with the admin token (202); wait for failure again; assert 1 open and 1 replayed dead letter for the event (Req 10.10, 10.11).
8. Assert the API's and worker's queue names match by checking the job appears in `bull:events`.

`child.kill('SIGKILL')` calls `TerminateProcess` on Windows, so the test runs the same on Windows and Linux with Docker Desktop. The root `package.json` gets `"test:e2e": "pnpm -r --if-present run test:e2e"`; `pnpm test` stays Docker-free (Req 10.12).

### Smoke checks (manual)

- `docker compose ... down -v && up -d`; confirm `002_week2.sql` applied (`\d deployments`, `\d dead_letters`) (Req 1.1–1.5).
- `pnpm install`, `pnpm build`, `pnpm test` succeed with Docker stopped (Req 3.1, 9.9, 9.10).
- `git check-ignore .env` prints `.env`; secret grep from `git-safety.md` shows only placeholders before each commit (Req 8.3, 8.4).

### Security notes

- Redis receives only delivery IDs; payloads stay in Postgres.
- All SQL is parameterized.
- The admin token is compared in constant time and never logged.
- Dead-letter `error` text has stack frames and URL credentials removed.
- `.env` stays gitignored; `.env.example` holds placeholders only.
