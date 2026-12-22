# DevFlow v2

DevFlow is a self-hostable platform that ranks the code changes most likely
associated with a production incident. It ingests GitHub webhooks (pull
requests, pushes, check runs, deployments), watches error rate and p95 latency
per service, detects anomalies with a rolling median/MAD baseline, scores
every recent deployment with five weighted signals, and asks an LLM to explain
the evidence with validated citations. A Next.js dashboard shows incidents,
ranked suspects with their score breakdown, the AI summary and the deployment
timeline, updated live over WebSockets.

The ranking comes from the deterministic scoring engine. The LLM explains it;
it does not choose the suspect. Correlation is not causation.

## Architecture

```mermaid
flowchart TD
  GH[GitHub webhooks] -->|HMAC-signed| API[API: NestJS]
  API -->|payload, unique delivery_id| PG[(PostgreSQL + TimescaleDB)]
  API -->|delivery id| Q[(Redis / BullMQ)]
  Q --> W[Worker]
  W --> PG
  SIM[Simulator] -->|metrics| PG
  W --> D[Detector: gRPC, median/MAD]
  D --> PG
  W --> C[Correlation engine]
  C --> L[LLM copilot + citation check]
  C --> PG
  L --> PG
  API -->|REST + WebSocket, JWT| WEB[Next.js dashboard]
```

More detail: [docs/architecture.md](docs/architecture.md) and
[docs/design-decisions.md](docs/design-decisions.md).

## Setup

Requirements: Docker Desktop, Node 22, pnpm.

```sh
pnpm install
cp .env.example .env    # then replace every placeholder secret
docker compose -f infra/docker-compose.yml --env-file .env up -d --build --wait
```

This starts TimescaleDB, Redis, the detector, the API (port 3000), the worker
and the dashboard (http://localhost:3001). Leave `LLM_API_KEY` empty to use the
offline mock copilot; set `LLM_BASE_URL`, `LLM_MODEL` and `LLM_API_KEY` for any
OpenAI-compatible gateway.

The same command starts DevFlow's own observability, on localhost only:

| Service | URL | What |
|---|---|---|
| Grafana | http://localhost:3002 (user `admin`, password `GRAFANA_ADMIN_PASSWORD`) | "DevFlow overview" dashboard: webhooks/s by status, webhook and per-route p95 latency, queue depth, job processing and queue-wait p95, job outcomes, errors, dead letters |
| Prometheus | http://localhost:9090 | Scrapes `api:9464/metrics` and `worker:9465/metrics` every 15 s |
| Jaeger | http://localhost:16686 | OpenTelemetry traces (OTLP/HTTP) from `devflow-api` and `devflow-worker`: HTTP, Nest handlers, Postgres and Redis spans |

The Prometheus ports are not published to the host. Metric labels are route
templates (`/incidents/:id`), methods and status codes, never raw paths.
Traces record SQL text with `$n` placeholders, not values, request bodies or headers.

## Demo

```sh
pnpm build
pnpm mint-dev-jwt --role admin          # prints a local JWT for the dashboard
cd simulator
node --env-file=../.env dist/seed.js    # repository and services
node --env-file=../.env dist/live.js    # one scenario in real time
```

`live.js` loads a 2-hour warm-up, sends the scenario's webhooks, then inserts
metric points as their timestamps pass, so the fault starts about two minutes
later. Open the dashboard, paste the token (under "Local development"), and
watch the incident open, the suspects rank, and the AI summary appear.

## Sign-in and access

- **GitHub login.** Set `GITHUB_OAUTH_CLIENT_ID` and `GITHUB_OAUTH_CLIENT_SECRET`
  (an OAuth App with callback `http://localhost:3000/auth/github/callback`) and
  click "Sign in with GitHub". The API runs the authorization-code flow with
  PKCE and a signed `state` cookie. On every login it upserts the `users` row and
  replaces the user's `memberships` with the DevFlow repositories they can see on
  GitHub, then issues the usual HS256 JWT (8 h) with a `uid` claim. The GitHub
  access token is not stored. With the default `read:user` scope only public
  repositories count; add `repo` to `GITHUB_OAUTH_SCOPES` for private ones.
- **Membership on every request.** For a login JWT the API ignores any role or
  repos in the token and reads `users.role` and `memberships` on each HTTP
  request and on each WebSocket `subscribe`. Open WebSocket connections recheck
  every 60 s and drop repositories that were revoked. Every read endpoint,
  `POST /incidents/:id/summarize` and `POST /dlq/:id/replay` is limited to member
  repositories; anything else answers 404, as if it did not exist.
- **Repositories GitHub cannot grant.** The simulator's repository (`devflow-sim/shop`)
  is not a real GitHub repository, so a GitHub login gives no membership for it and the
  dashboard shows no data (status "no repositories"). An admin grants it once, after the
  user has signed in:
  `pnpm grant-membership --github-user <login or numeric id> --repo devflow-sim/shop`
  (`--revoke` removes it). These grants are stored with `source = 'manual'` and survive
  later logins; GitHub-derived memberships are replaced on every login. Existing
  databases need `infra/database/005_membership_source.sql` once (command in the file).
- **Roles.** `admin` (summaries, dead-letter replay) or `viewer`. Users listed in
  `GITHUB_ADMIN_IDS` become admins at login; that list only promotes, so demote
  with `UPDATE users SET role = 'viewer' WHERE github_id = ...`. The DB value
  `member` is treated as viewer. The old `DLQ_ADMIN_TOKEN` is gone; replay needs
  an admin JWT.
- **Dev tokens.** `pnpm mint-dev-jwt --role admin [--repos 1,2]` still works
  locally. Such tokens have no `uid`, so their claims are used as they are
  (no `--repos` means every repository). Set `AUTH_DEV_TOKENS=false` in any shared
  deployment to refuse them.

Tests: `pnpm test` (no Docker needed), `pnpm test:e2e` (Docker, includes the
replay test). `pnpm test:ui` runs the Playwright test (`apps/web/e2e/`) against
the running stack: it starts one live scenario and checks that the new incident
and its top suspect appear on the dashboard without a reload (about 1.5 min).
Install the browser once with `pnpm --filter @devflow/web exec playwright install chromium`. Rerun the evaluation for one seed with
`pwsh scripts/eval-seed.ps1 -Seed 42 [-Real]` after `pnpm build`; it uses a
separate compose project (`devfloweval`) and deletes that project's volume first.
The load test, `powershell -File scripts/load-test.ps1 -WebhookRate 50`, works the
same way with project `devflowbench` and runs k6 in the `grafana/k6` container.

## Measured results

All numbers come from **simulated data** (`simulator/`, seeds 42, 7, 1337),
not production traffic. Full tables: [docs/benchmarks.md](docs/benchmarks.md).

**Detection** (onset tolerance 5 min, 22 incidents and 4 harmless deployments per seed):

| Seed | Precision | Recall | Mean onset error |
|---|---:|---:|---:|
| 42 (tuning) | 100.0% | 100.0% (22/22) | 9.5 s |
| 7 | 100.0% | 100.0% (22/22) | 11.6 s |
| 1337 | 100.0% | 100.0% (22/22) | 16.4 s |

**Correlation** (scenarios with a causal deployment):

| Seed | Top-1 | Top-3 | Competing deployments Top-1 | No-cause case correct |
|---|---:|---:|---:|---:|
| 42 | 95.2% (20/21) | 100.0% (21/21) | 4/5 | 0/1 |
| 7 | 90.5% (19/21) | 100.0% (21/21) | 3/5 | 0/1 |
| 1337 | 90.5% (19/21) | 100.0% (21/21) | 3/5 | 0/1 |

**AI copilot** (model `openai/gpt-oss-120b` via the Groq gateway, `api.groq.com`,
simulated data, run 2026-12-21 and 2026-12-22 on the corrected labels):

| Seed | Engine Top-1 | AI Top-1 | Agreement | Invalid citations | Unverified | Schema-invalid | No-cause: null or low |
|---|---:|---:|---:|---:|---:|---:|---|
| 42 | 95.2% (20/21) | 90.5% (19/21) | 100.0% (22/22) | 0.7% (1/135) | 1 | 0 | yes |
| 7 | 90.5% (19/21) | 81.0% (17/21) | 100.0% (21/21) | 0.7% (1/146) | 1 | 1 | yes |
| 1337 | 90.5% (19/21) | 81.0% (17/21) | 100.0% (19/19) | 0.8% (1/124) | 1 | 3 | no |

On all three seeds the AI agreed with the engine on every stored summary. It did
not improve on the engine's Top-1; the gap comes from schema-invalid and
unverified responses, which count as wrong. On seed 1337 the no-cause case got a
schema-invalid response, so it is scored "no". Mock-provider rows in
benchmarks.md check the pipeline only and are not AI accuracy.

**Detector throughput** (AMD Ryzen 5 7520U, Node 22, 105,600 points, median of 5 runs):
495,292 points/s in process; 198,877 points/s over gRPC including the database read.

**Replay test** (`pnpm test:e2e`, 2026-12-19): one signed delivery sent 1,000
times while the worker was SIGKILLed 4 times gave 1 accepted (202) and 999
duplicate (200) responses, **1** events row, **1** deployments row and **0**
dead_letters rows, in 19.2 s. The dead-letter replay and database-outage retry
scenarios also passed.
**Load test** (k6, `scripts/load-test.ps1`, 2026-12-21, one API and one worker
in Docker Desktop on the same laptop as k6, seed 42 data loaded):

| Offered webhooks/s | Accepted/s | Webhook p95 | Read p95 (`/incidents`) | Webhook to WebSocket p50 / p95 |
|---:|---:|---:|---:|---:|
| 50 | 49.2 | 835 ms | 993 ms | 31 ms / 907 ms |
| 200 | 86.0 | 6,649 ms | 6,231 ms | 4,623 ms / 6,761 ms |

Ingestion saturates at about 85 webhooks/s, limited by the single API process
(about 93% CPU). No webhook was rejected or lost, and the worker queue drained
within 1.4 s of each run. Per-endpoint numbers: [docs/benchmarks.md](docs/benchmarks.md).

## Limitations

- Correlation is not causation. A high score means a deployment fits the
  evidence, not that it caused the incident.
- The no-cause case is misattributed on all three seeds: in the
  dependency-failure scenario with no causal deployment, a decoy deployment
  scores 0.319 (seed 42), just above the 0.3 threshold, so the engine still
  blames a deployment.
- Detector settings were tuned on seed 42. Seeds 7 and 1337 come from the same
  generator, so they test noise and timing, not real traffic.
- Dependency-failure scenarios were relabeled on 2026-12-19 to use the upstream
  service as the affected service. Earlier results used the downstream service.
- `pull_request.files` is a simulator extension. Real `pull_request` webhooks
  do not include the file list; it would have to come from the GitHub API.
- Service mapping (`services.yaml`, dependency map) is maintained by hand.
