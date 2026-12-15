# Design Document

## Overview

Week 1 delivers the DevFlow foundation: a pnpm workspace over the existing folders, a Docker Compose stack with TimescaleDB (PostgreSQL 16) and Redis 7, a single SQL init script for the 12 tables in Section 7, and a NestJS API that verifies, deduplicates, and stores GitHub webhooks.

The request path is synchronous in Week 1: verify signature, validate headers, parse JSON, normalize, insert. Week 2 replaces the direct insert with an enqueue step. The normalization and verification code are written as pure functions so that change does not touch them.

### Key decisions

| Decision | Choice | Alternatives considered | Reason |
|---|---|---|---|
| Body handling on the webhook route | `express.raw()` mounted only on `/webhooks/github`, Nest's built-in body parser disabled | Nest `rawBody: true` with the global JSON parser | With the global JSON parser, an unsigned request with malformed JSON fails with 400 before the signature check runs. Raw parsing lets the API verify first (Req 4.9) and return 401 to unauthenticated callers. |
| Duplicate detection | `INSERT ... ON CONFLICT (delivery_id) DO NOTHING RETURNING id` | `SELECT` then `INSERT`; catching error `23505` | One statement, no race window between check and insert, and no failed transaction on the duplicate path (Req 5.6, 5.7). |
| Database access | `pg` (node-postgres) `Pool` behind a small `EventStore` class | TypeORM, Prisma, Drizzle | The schema is SQL-first (`001_init.sql`). An ORM would duplicate the schema definition and add migration tooling that Week 1 does not need. Revisit if query count grows. |
| Test runner | Jest with `ts-jest` (NestJS default) and `fast-check` | Vitest | Vitest needs an SWC plugin for Nest decorator metadata. Jest works with the Nest CLI scaffold unchanged. |
| Module format for `apps/api` | `"type": "commonjs"` in `apps/api/package.json` | ESM | The root `package.json` is `"type": "module"`. NestJS tooling and `ts-jest` are simplest under CommonJS, so the API package overrides it locally. |
| Repository linkage | Upsert `repositories` on `github_id` in the same transaction as the event insert | Store `repo_id` NULL until a GitHub App install flow exists | Later weeks query events by repository. Upserting from `payload.repository` keeps that working from day one (Req 6.6). |

## Architecture

```mermaid
flowchart LR
    GH[GitHub] -->|POST /webhooks/github| RAW[express.raw 25 MB]
    RAW --> CTRL[WebhooksController]
    CTRL --> SIG{verifySignature}
    SIG -->|invalid| R401[401]
    SIG -->|valid| HDR{delivery + event headers}
    HDR -->|missing| R400a[400]
    HDR -->|present| PARSE{JSON.parse}
    PARSE -->|invalid| R400b[400]
    PARSE -->|ok| NORM[normalizeEvent]
    NORM --> STORE[EventStore.insert]
    STORE -->|inserted| R202[202 accepted]
    STORE -->|conflict| R200[200 duplicate]
    STORE -->|connection error| R503[503]
    STORE --> PG[(TimescaleDB / PostgreSQL 16)]
    REDIS[(Redis 7)]:::idle
    classDef idle stroke-dasharray: 5 5
```

Redis runs in the Compose_Stack but the API does not connect to it in Week 1.

### Repository layout after Week 1

```text
devflow/
├── package.json              # existing; scripts added, packageManager kept
├── pnpm-workspace.yaml
├── tsconfig.base.json
├── .gitignore
├── .env.example
├── apps/
│   ├── api/                  # NestJS (this spec)
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   ├── jest.config.js
│   │   ├── src/
│   │   │   ├── main.ts
│   │   │   ├── app.module.ts
│   │   │   ├── config/env.ts
│   │   │   ├── database/database.module.ts
│   │   │   └── webhooks/
│   │   │       ├── webhooks.module.ts
│   │   │       ├── webhooks.controller.ts
│   │   │       ├── webhooks.service.ts
│   │   │       ├── signature.ts
│   │   │       ├── normalize.ts
│   │   │       └── event-store.ts
│   │   └── test/
│   │       ├── signature.spec.ts
│   │       ├── normalize.spec.ts
│   │       ├── webhooks.service.spec.ts
│   │       ├── webhooks.controller.spec.ts
│   │       ├── env.spec.ts
│   │       └── fakes/in-memory-event-store.ts
│   ├── web/package.json      # placeholder
│   └── worker/package.json   # placeholder
├── services/detector/package.json   # placeholder
├── simulator/package.json           # placeholder
└── infra/
    ├── docker-compose.yml
    └── database/001_init.sql
```

## Components and Interfaces

### Workspace (Req 1)

`pnpm-workspace.yaml`:

```yaml
packages:
  - apps/api
  - apps/web
  - apps/worker
  - services/detector
  - simulator
```

Root `package.json` keeps `packageManager` and `devEngines`, sets `"private": true`, and adds:

```json
"scripts": {
  "build": "pnpm -r --if-present run build",
  "test": "pnpm -r --if-present run test",
  "lint": "pnpm -r --if-present run lint"
}
```

Package names: `@devflow/api`, `@devflow/web`, `@devflow/worker`, `@devflow/detector`, `@devflow/simulator`. Placeholders contain only `name`, `version`, and `private: true`. Their real scaffolds belong to later weeks.

`tsconfig.base.json` sets `strict`, `target: ES2022`, `esModuleInterop`, `skipLibCheck`, `forceConsistentCasingInFileNames`. `apps/api/tsconfig.json` extends it and adds `module: commonjs`, `experimentalDecorators`, `emitDecoratorMetadata`, `outDir: dist`.

### Compose_Stack (Req 2)

```yaml
services:
  db:
    image: timescale/timescaledb:latest-pg16
    environment:
      POSTGRES_USER: ${POSTGRES_USER:-devflow}
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:-devflow}
      POSTGRES_DB: ${POSTGRES_DB:-devflow}
    ports: ["${POSTGRES_PORT:-5432}:5432"]
    volumes:
      - db-data:/var/lib/postgresql/data
      - ./database:/docker-entrypoint-initdb.d:ro
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U $${POSTGRES_USER} -d $${POSTGRES_DB}"]
      interval: 5s
      timeout: 3s
      retries: 10
  redis:
    image: redis:7
    ports: ["${REDIS_PORT:-6379}:6379"]
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 5s
      timeout: 3s
      retries: 10
volumes:
  db-data:
```

The Postgres image runs init scripts only when the data volume is empty. Re-applying the schema needs `docker compose down -v`. This is documented in `.env.example` comments and the root README section added by this spec.

`.env.example` lists `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`, `POSTGRES_PORT`, `REDIS_PORT`, `DATABASE_URL`, `GITHUB_WEBHOOK_SECRET`, `PORT`. `.gitignore` includes `.env`, `.env.*`, `!.env.example`, `node_modules`, `dist`, `coverage`.

### Signature_Verifier (Req 4)

```ts
// signature.ts
export const SIGNATURE_PREFIX = 'sha256=';

export function computeSignature(rawBody: Buffer, secret: string): string;
// returns 'sha256=' + hex(HMAC-SHA256(secret, rawBody))

export function verifySignature(
  rawBody: Buffer,
  header: string | undefined,
  secret: string,
): boolean;
```

`verifySignature` algorithm:

1. Return `false` if `header` is `undefined` or empty.
2. Return `false` if `header` does not start with `sha256=`.
3. `expected = Buffer.from(computeSignature(rawBody, secret), 'utf8')`; `received = Buffer.from(header, 'utf8')`.
4. Return `false` if `received.length !== expected.length` (Req 4.5). `timingSafeEqual` throws on length mismatch, so this check must come first. The length of a valid signature is public (71 bytes), so the early return leaks nothing useful.
5. Return `crypto.timingSafeEqual(received, expected)`.

The function never throws for any string input.

### Event normalization (Req 6.1–6.7)

```ts
// normalize.ts
export interface NormalizedEvent {
  deliveryId: string;
  type: string;
  actor: string | null;
  occurredAt: Date;
  payload: unknown;
  repository: { githubId: number; name: string } | null;
}

export function normalizeEvent(input: {
  deliveryId: string;
  eventType: string;
  payload: unknown;
  receivedAt: Date;
}): NormalizedEvent;
```

- `actor` is `payload.sender.login` when it is a string, else `null`.
- `repository` is set when `payload.repository.id` is a number. `name` is `payload.repository.full_name` when it is a string, else `String(id)` (the column is `NOT NULL`).
- `occurredAt` is `receivedAt`. The controller captures `receivedAt` with an injectable clock so tests can fix it.

### EventStore (Req 5.3–5.7, 6.6, 6.9)

```ts
// event-store.ts
export interface InsertResult { inserted: boolean }

export abstract class EventStore {
  abstract insert(event: NormalizedEvent): Promise<InsertResult>;
}

export class PgEventStore extends EventStore { constructor(pool: Pool) }
```

`PgEventStore.insert` runs one transaction:

```sql
-- only when event.repository is not null
INSERT INTO repositories (github_id, name)
VALUES ($1, $2)
ON CONFLICT (github_id) DO UPDATE SET name = EXCLUDED.name
RETURNING id;

INSERT INTO events (delivery_id, type, repo_id, actor, occurred_at, payload)
VALUES ($1, $2, $3, $4, $5, $6::jsonb)
ON CONFLICT (delivery_id) DO NOTHING
RETURNING id;
```

`inserted` is `rowCount === 1` on the second statement. A conflict leaves the existing row untouched (Req 5.5). All values are passed as parameters.

`EventStore` is an abstract class so Nest can inject it by token, and tests can bind an `InMemoryEventStore` that keeps a `Map<deliveryId, NormalizedEvent>` and only sets a key when it is absent.

### WebhooksService

```ts
export type IngestResult =
  | { status: 'accepted'; deliveryId: string }
  | { status: 'duplicate'; deliveryId: string };

export class WebhooksService {
  constructor(store: EventStore, clock: Clock)
  ingest(deliveryId: string, eventType: string, payload: unknown): Promise<IngestResult>;
}
```

It calls `normalizeEvent` then `store.insert`. It maps database connection failures to `ServiceUnavailableException` (see Error Handling).

### WebhooksController (Req 4.1, 4.6–4.9, 5.1–5.4, 6.8)

```ts
@Controller('webhooks')
export class WebhooksController {
  @Post('github')
  async receive(
    @Req() req: Request,                         // req.body is Buffer from express.raw
    @Headers('x-hub-signature-256') signature: string | undefined,
    @Headers('x-github-delivery') deliveryId: string | undefined,
    @Headers('x-github-event') eventType: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<IngestResult>;
}
```

Order of checks, each failing fast:

1. Body must be a `Buffer` (an empty body becomes an empty Buffer). `verifySignature(body, signature, secret)` false → `UnauthorizedException` (401).
2. Missing or empty `X-GitHub-Delivery` or `X-GitHub-Event` → `BadRequestException` (400).
3. `JSON.parse(body.toString('utf8'))` throws → `BadRequestException` (400).
4. `service.ingest(...)`. Set status 202 for `accepted`, 200 for `duplicate`.

The secret comes from the validated config provider, not `process.env` at call time.

### Bootstrap and config (Req 4.2, 4.10, 6.10)

```ts
// config/env.ts
export interface AppConfig { port: number; databaseUrl: string; webhookSecret: string }
export function loadConfig(env: NodeJS.ProcessEnv): AppConfig; // throws ConfigError naming the variable
```

`loadConfig` throws when `GITHUB_WEBHOOK_SECRET` or `DATABASE_URL` is missing or empty. `main.ts` catches the error, prints the message (which names the variable but never its value), and calls `process.exit(1)`.

```ts
const app = await NestFactory.create(AppModule, { bodyParser: false });
app.use('/webhooks/github', express.raw({ type: '*/*', limit: '25mb' }));
app.use(express.json({ limit: '1mb' }));   // other routes in later weeks
app.enableShutdownHooks();                 // closes the pg Pool
```

### Logging (Req 4.11)

The controller logs at most: outcome, delivery ID, event type, HTTP status. It never logs headers, the body, the secret, or the signature. Nest's default exception filter logs only the exception message, and the messages used here are fixed strings (`'Invalid signature'`, `'Missing X-GitHub-Delivery header'`).

## Data Models

`infra/database/001_init.sql` runs in one transaction except for `CREATE EXTENSION` and `create_hypertable`, which are safe at top level.

```sql
CREATE EXTENSION IF NOT EXISTS timescaledb;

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

CREATE TABLE metrics (
  time        TIMESTAMPTZ NOT NULL,
  service_id  BIGINT NOT NULL REFERENCES services(id),
  name        TEXT   NOT NULL,
  value       DOUBLE PRECISION NOT NULL
);
SELECT create_hypertable('metrics', 'time');
CREATE INDEX metrics_service_name_time_idx ON metrics (service_id, name, time DESC);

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
```

Notes:

- `metrics` has no primary key. TimescaleDB requires any unique index on a hypertable to include the partition column, and Section 7 lists no id for metrics.
- `dead_letters.event_id` is nullable so Week 2 can record failures that happen before an event row exists.
- Role values are a starting set. Week 7 (roles) may change them with a new migration file.

## Error Handling

| Condition | Detected by | Response | Event stored |
|---|---|---|---|
| Missing `X-Hub-Signature-256` | `verifySignature` | 401 `Invalid signature` | No |
| Header without `sha256=` prefix | `verifySignature` | 401 | No |
| Wrong-length or mismatched signature | `verifySignature` | 401 | No |
| Missing `X-GitHub-Delivery` | Controller | 400 `Missing X-GitHub-Delivery header` | No |
| Missing `X-GitHub-Event` | Controller | 400 `Missing X-GitHub-Event header` | No |
| Body not valid JSON | Controller | 400 `Invalid JSON body` | No |
| Body over 25 MB | `express.raw` | 413 | No |
| Delivery ID already stored | `ON CONFLICT DO NOTHING` | 200 `{status: 'duplicate'}` | Existing row unchanged |
| Database unreachable | `WebhooksService` | 503 | No |
| Other database error | `WebhooksService` | 500 | No (transaction rolled back) |
| `GITHUB_WEBHOOK_SECRET` or `DATABASE_URL` unset | `loadConfig` | Process exits with code 1 | n/a |

"Database unreachable" means a `pg` error whose `code` is one of `ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, `ENOTFOUND`, or a SQLSTATE in class `08` (connection exception) or `57P01`–`57P03` (admin shutdown, crash shutdown, cannot connect now), or a pool connection timeout. `isConnectionError(err)` encapsulates this list and has its own example tests.

Signature checks run before header checks, so an unauthenticated caller cannot probe which headers the API expects.

## Testing Strategy

All Week 1 tests are unit tests that run without Docker (Req 7.7). They use Jest, `@nestjs/testing`, `supertest`, and `fast-check`.

### Property-based tests

Library: `fast-check`. Each property runs at least 100 iterations (`{ numRuns: 100 }`). Each test is tagged with a comment: `// Feature: week1-foundation, Property N: <title>`.

### Example and edge-case tests

- `signature.spec.ts`: missing header, empty header, `sha1=` prefix, valid prefix with 63 hex chars, one-byte body change, `timingSafeEqual` spy called on a same-length header and not called on a wrong-length header (Req 4.4, 4.5, 7.1–7.3).
- `webhooks.controller.spec.ts` (Nest testing module, `express.raw` applied as in `main.ts`, `InMemoryEventStore` bound to `EventStore`, fixed clock):
  - First delivery → 202 `{status: 'accepted', deliveryId}` (Req 5.3, 7.4).
  - Same delivery ID with a different payload → 200 `{status: 'duplicate'}`, stored row equals the first payload (Req 5.4, 5.5, 7.4, 7.5).
  - Bad signature → 401; missing delivery header → 400; missing event header → 400 (Req 4.6–4.8, 5.1, 5.2, 7.6).
  - Unsigned malformed JSON → 401, not 400 (Req 4.9).
  - Signed malformed JSON → 400 (Req 6.8).
  - Signed body with unusual whitespace and key order verifies, proving the raw bytes reach the verifier (Req 4.2).
  - Store throwing an `ECONNREFUSED` error → 503 (Req 6.9).
  - Logger spy on a rejected request contains neither the secret nor the signature (Req 4.11).
- `env.spec.ts`: missing and empty `GITHUB_WEBHOOK_SECRET` throw an error naming the variable; message does not contain any secret value (Req 4.10).

### Deferred integration and smoke checks

These need a running database and are run manually in Week 1. A Testcontainers suite for them is an optional task.

- Schema: run `001_init.sql` on a fresh `timescale/timescaledb:latest-pg16` container; assert the 12 tables exist, the UNIQUE constraints on `events.delivery_id`, `incidents.dedupe_key`, `repositories.github_id`, `users.github_id` exist, and `metrics` appears in `timescaledb_information.hypertables` (Req 3.1–3.13).
- `PgEventStore`: 20 concurrent inserts with one delivery ID produce one row; a second insert returns `inserted: false` and leaves the row unchanged; repository upsert sets `repo_id` (Req 5.6, 5.7, 6.6).
- Workspace and infra: `pnpm install`, `pnpm test`, `docker compose -f infra/docker-compose.yml config`, and `docker compose up -d` with both health checks reaching `healthy` (Req 1.1–1.7, 2.1–2.7, 6.10).

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system: a formal statement about what the system should do. Properties bridge human-readable specifications and machine-verifiable correctness guarantees.*

### Property 1: Correctly signed bodies are accepted

*For any* byte array `body` (including empty) and any non-empty string `secret`, `verifySignature(body, computeSignature(body, secret), secret)` returns `true`.

**Validates: Requirements 4.3, 7.1**

### Property 2: Tampered bodies and wrong secrets are rejected

*For any* byte array `body`, non-empty strings `secret` and `otherSecret` with `secret !== otherSecret`, and any index `i` within `body` with a replacement byte different from `body[i]`: `verifySignature(body, computeSignature(body, otherSecret), secret)` returns `false`, and `verifySignature(mutate(body, i), computeSignature(body, secret), secret)` returns `false`.

**Validates: Requirements 4.8, 7.2, 7.3**

### Property 3: Malformed signature headers are rejected without throwing

*For any* byte array `body`, non-empty `secret`, and any string `header` that is not equal to `computeSignature(body, secret)` (generated to include strings without the `sha256=` prefix, `sha256=` followed by hex of every length from 0 to 80, and arbitrary unicode), `verifySignature(body, header, secret)` returns `false` and does not throw.

**Validates: Requirements 4.5, 4.7, 7.2**

### Property 4: Normalization preserves header and payload fields

*For any* non-empty `deliveryId`, non-empty `eventType`, date `receivedAt`, and JSON value `payload` (generated to sometimes include `sender.login` and `repository.{id, full_name}` with valid and invalid types), `normalizeEvent` returns an object where `deliveryId` and `type` equal the inputs, `occurredAt` equals `receivedAt`, `payload` deep-equals the input, `actor` equals `payload.sender.login` when it is a string and `null` otherwise, and `repository` is `{githubId: payload.repository.id, name}` when `payload.repository.id` is a number and `null` otherwise.

**Validates: Requirements 6.1, 6.2, 6.3, 6.4, 6.5, 6.6, 6.7**

### Property 5: Delivery ingestion is idempotent per delivery ID

*For any* sequence of deliveries `(deliveryId, payload)` where IDs are drawn from a small pool so repeats are common, ingesting them in order through `WebhooksService` with an `InMemoryEventStore` yields `accepted` exactly for the first occurrence of each ID and `duplicate` for every later occurrence, and afterwards the store holds exactly one event per distinct ID, equal to the normalized first delivery for that ID.

**Validates: Requirements 5.3, 5.4, 5.5, 7.4, 7.5**
