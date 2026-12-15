# Implementation Plan: Week 1 Foundation

## Overview

Set up the pnpm workspace and local infrastructure, write the schema, then build the webhook path bottom-up: pure functions (signature, normalization, config), then the store, service, and controller, then bootstrap. Language: TypeScript (NestJS, Jest, fast-check).

## Tasks

- [x] 1. Set up the pnpm workspace
  - [x] 1.1 Create workspace config and root scripts
    - Add `pnpm-workspace.yaml` listing `apps/api`, `apps/web`, `apps/worker`, `services/detector`, `simulator`
    - Update root `package.json`: add `"private": true` and `build`, `test`, `lint` scripts using `pnpm -r --if-present run <script>`; keep `packageManager` and `devEngines` unchanged
    - Add `tsconfig.base.json` with `strict`, `target: ES2022`, `esModuleInterop`, `skipLibCheck`, `forceConsistentCasingInFileNames`
    - Add `.gitignore` with `node_modules`, `dist`, `coverage`, `.env`, `.env.*`, `!.env.example`
    - _Requirements: 1.1, 1.3, 1.4, 1.5, 2.7_
  - [x] 1.2 Create placeholder packages
    - Add `package.json` with `name`, `version`, `private: true` to `apps/web` (`@devflow/web`), `apps/worker` (`@devflow/worker`), `services/detector` (`@devflow/detector`), `simulator` (`@devflow/simulator`)
    - _Requirements: 1.2_
  - [x] 1.3 Scaffold the `@devflow/api` package
    - Add `apps/api/package.json` with `"type": "commonjs"`, scripts `build` (`nest build` or `tsc`), `start`, `test` (`jest`), `lint`
    - Dependencies: `@nestjs/common`, `@nestjs/core`, `@nestjs/platform-express`, `reflect-metadata`, `rxjs`, `express`, `pg`
    - Dev dependencies: `typescript`, `@types/node`, `@types/express`, `@types/pg`, `jest`, `ts-jest`, `@types/jest`, `@nestjs/testing`, `supertest`, `@types/supertest`, `fast-check`
    - Add `apps/api/tsconfig.json` extending `../../tsconfig.base.json` with `module: commonjs`, `experimentalDecorators`, `emitDecoratorMetadata`, `outDir: dist`
    - Add `apps/api/jest.config.js` using `ts-jest`, roots `test/`
    - Run `pnpm install` at the root and confirm it succeeds
    - _Requirements: 1.2, 1.6_

- [x] 2. Add local infrastructure and schema
  - [x] 2.1 Write `infra/docker-compose.yml` and `.env.example`
    - `db` service on `timescale/timescaledb:latest-pg16` with env-driven credentials and defaults, named volume `db-data`, `./database` mounted read-only at `/docker-entrypoint-initdb.d`, `pg_isready` health check
    - `redis` service on `redis:7` with `redis-cli ping` health check
    - `.env.example` at the repo root with `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`, `POSTGRES_PORT`, `REDIS_PORT`, `DATABASE_URL`, `GITHUB_WEBHOOK_SECRET`, `PORT`, plus a comment that init scripts run only on an empty volume
    - _Requirements: 2.1, 2.2, 2.3, 2.4, 2.5, 2.6_
  - [x] 2.2 Write `infra/database/001_init.sql`
    - Enable `timescaledb`; create the 12 tables exactly as in the design Data Models section
    - Include UNIQUE on `events.delivery_id`, `incidents.dedupe_key`, `repositories.github_id`, `users.github_id`; composite PK on `memberships`; all FKs; JSONB and TIMESTAMPTZ column types
    - Call `create_hypertable('metrics', 'time')` and add the metrics and events indexes
    - _Requirements: 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 3.7, 3.8, 3.9, 3.10, 3.11, 3.12_
  - [x] 2.3 Smoke-test the stack and schema
    - Run `docker compose -f infra/docker-compose.yml config`, then `up -d`; confirm both services reach `healthy`
    - Query `information_schema.tables` for the 12 tables and `timescaledb_information.hypertables` for `metrics`
    - _Requirements: 2.5, 3.2, 3.8, 3.13_

- [x] 3. Checkpoint: workspace installs and the database initializes
  - Ensure `pnpm install` succeeds and the schema loads without errors; ask the user if questions arise.

- [x] 4. Implement pure webhook logic
  - [x] 4.1 Implement `src/webhooks/signature.ts`
    - Export `SIGNATURE_PREFIX`, `computeSignature(rawBody, secret)`, `verifySignature(rawBody, header, secret)`
    - Check missing/empty header, `sha256=` prefix, byte-length equality, then `crypto.timingSafeEqual`; never throw
    - _Requirements: 4.3, 4.4, 4.5, 4.6, 4.7, 4.8_
  - [x] 4.2 Write property test for valid signatures
    - **Property 1: Correctly signed bodies are accepted**
    - **Validates: Requirements 4.3, 7.1**
  - [x] 4.3 Write property test for tampering and wrong secrets
    - **Property 2: Tampered bodies and wrong secrets are rejected**
    - **Validates: Requirements 4.8, 7.2, 7.3**
  - [x] 4.4 Write property test for malformed headers
    - **Property 3: Malformed signature headers are rejected without throwing**
    - **Validates: Requirements 4.5, 4.7, 7.2**
  - [x] 4.5 Write signature example tests in `test/signature.spec.ts`
    - Missing header, empty header, `sha1=` prefix, 63-hex-char signature, one-byte body change, different secret
    - Spy on `crypto.timingSafeEqual`: called for a same-length header, not called for a wrong-length header
    - _Requirements: 4.4, 4.5, 7.1, 7.2, 7.3_
  - [x] 4.6 Implement `src/webhooks/normalize.ts`
    - Export `NormalizedEvent` and `normalizeEvent({ deliveryId, eventType, payload, receivedAt })`
    - Extract `actor` from `sender.login` (string only) and `repository` from `repository.id` (number) and `repository.full_name` (fallback `String(id)`)
    - _Requirements: 6.1, 6.2, 6.3, 6.4, 6.5, 6.6, 6.7_
  - [ ]* 4.7 Write property test for normalization
    - **Property 4: Normalization preserves header and payload fields**
    - **Validates: Requirements 6.1, 6.2, 6.3, 6.4, 6.5, 6.6, 6.7**
  - [x] 4.8 Implement `src/config/env.ts` with tests
    - `loadConfig(env)` returns `{ port, databaseUrl, webhookSecret }`; throws an error naming `GITHUB_WEBHOOK_SECRET` or `DATABASE_URL` when missing or empty, without including any values
    - `test/env.spec.ts`: missing secret, empty secret, missing database URL, valid env
    - _Requirements: 4.10, 4.11_

- [x] 5. Implement storage, service, and controller
  - [x] 5.1 Implement `src/webhooks/event-store.ts` and `src/database/database.module.ts`
    - Abstract `EventStore` with `insert(event): Promise<{ inserted: boolean }>`
    - `PgEventStore`: one transaction; upsert `repositories` on `github_id` when `event.repository` is set; `INSERT INTO events ... ON CONFLICT (delivery_id) DO NOTHING RETURNING id`; `inserted = rowCount === 1`; parameterized values only; roll back on error
    - `DatabaseModule` provides a `pg.Pool` from `AppConfig.databaseUrl` and closes it on shutdown
    - _Requirements: 5.5, 5.6, 5.7, 6.6, 6.7_
  - [x] 5.2 Implement the in-memory fake and `WebhooksService`
    - `test/fakes/in-memory-event-store.ts`: `Map` keyed by delivery ID that only sets absent keys
    - `src/webhooks/webhooks.service.ts`: `ingest(deliveryId, eventType, payload)` uses an injected `Clock`, calls `normalizeEvent` then `store.insert`, returns `accepted` or `duplicate`
    - Add `isConnectionError(err)` covering `ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, `ENOTFOUND`, SQLSTATE class `08`, `57P01`–`57P03`, and pool connection timeouts; map these to `ServiceUnavailableException`, other errors propagate as 500
    - _Requirements: 5.3, 5.4, 5.5, 6.5, 6.9_
  - [x] 5.3 Write property test for idempotent ingestion
    - **Property 5: Delivery ingestion is idempotent per delivery ID**
    - **Validates: Requirements 5.3, 5.4, 5.5, 7.4, 7.5**
  - [x] 5.4 Write `isConnectionError` example tests
    - Each listed code returns true; a unique-violation `23505` and a generic `Error` return false
    - _Requirements: 6.9_
  - [x] 5.5 Implement `src/webhooks/webhooks.controller.ts` and `webhooks.module.ts`
    - `POST /webhooks/github` reads the raw `Buffer` body and headers
    - Order: verify signature (401) → require `X-GitHub-Delivery` and `X-GitHub-Event` (400) → `JSON.parse` (400) → `service.ingest`
    - Respond 202 for `accepted` and 200 for `duplicate` with `{ status, deliveryId }`
    - Log only outcome, delivery ID, event type, and status; never headers, body, secret, or signature
    - Bind `EventStore` to `PgEventStore` and provide the system `Clock` in `WebhooksModule`
    - _Requirements: 4.1, 4.6, 4.7, 4.8, 4.9, 4.11, 5.1, 5.2, 5.3, 5.4, 6.8_
  - [x] 5.6 Implement `src/app.module.ts` and `src/main.ts`
    - Load config with `loadConfig(process.env)`; on error print the message and `process.exit(1)`
    - `NestFactory.create(AppModule, { bodyParser: false })`; mount `express.raw({ type: '*/*', limit: '25mb' })` on `/webhooks/github` and `express.json({ limit: '1mb' })` elsewhere; `enableShutdownHooks()`
    - Export a `configureApp(app)` helper that applies the body parsers so tests can reuse it
    - _Requirements: 4.2, 4.10, 6.10_

- [x] 6. Write controller tests
  - [x] 6.1 Write `test/webhooks.controller.spec.ts`
    - Build the app with `@nestjs/testing`, apply `configureApp`, override `EventStore` with `InMemoryEventStore` and `Clock` with a fixed clock; sign requests with `computeSignature`
    - First delivery → 202 `accepted`; repeat with a different payload → 200 `duplicate` and the stored row still equals the first payload
    - Bad signature → 401; missing delivery header → 400; missing event header → 400
    - Unsigned malformed JSON → 401; signed malformed JSON → 400
    - Signed body with unusual whitespace and key order → 202
    - Store throwing an `ECONNREFUSED` error → 503
    - Logger spy on a rejected request contains neither the secret nor the signature
    - _Requirements: 4.1, 4.2, 4.6, 4.7, 4.8, 4.9, 4.11, 5.1, 5.2, 5.3, 5.4, 5.5, 6.8, 6.9, 7.4, 7.5, 7.6, 7.7_

- [x] 7. Checkpoint: all unit tests pass
  - Run `pnpm test` at the root and confirm exit code 0 with Docker stopped; ask the user if questions arise.
  - _Requirements: 1.7, 7.7_

- [ ]* 8. Add database integration tests with Testcontainers
  - [ ]* 8.1 Write schema integration test
    - Start `timescale/timescaledb:latest-pg16`, apply `001_init.sql`, assert the 12 tables, the four UNIQUE constraints, the `memberships` composite PK, and the `metrics` hypertable
    - _Requirements: 3.1, 3.2, 3.4, 3.5, 3.6, 3.7, 3.8, 3.12, 3.13_
  - [ ]* 8.2 Write `PgEventStore` integration test
    - 20 concurrent inserts with one delivery ID produce one row; a repeat returns `inserted: false` and leaves the row unchanged; repository upsert sets `events.repo_id`; payload without `repository` stores NULL `repo_id`
    - _Requirements: 5.5, 5.6, 5.7, 6.6, 6.7_

## Notes

- Tasks marked `*` are optional. The property tests (4.2, 4.3, 4.4, 4.7, 5.3) are strongly recommended because they cover the signature and duplicate logic across generated inputs.
- Property tests use `fast-check` with `{ numRuns: 100 }` and the tag comment `// Feature: week1-foundation, Property N: <title>`.
- Redis runs in Compose but is not used by the API until Week 2.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1"] },
    { "id": 1, "tasks": ["1.2", "1.3", "2.1", "2.2"] },
    { "id": 2, "tasks": ["2.3", "4.1", "4.6", "4.8"] },
    { "id": 3, "tasks": ["3", "4.2", "4.3", "4.4", "4.5", "4.7", "5.1"] },
    { "id": 4, "tasks": ["5.2"] },
    { "id": 5, "tasks": ["5.3", "5.4", "5.5"] },
    { "id": 6, "tasks": ["5.6"] },
    { "id": 7, "tasks": ["6.1", "8.1", "8.2"] },
    { "id": 8, "tasks": ["7"] }
  ]
}
```
