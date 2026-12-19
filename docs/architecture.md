# Architecture

DevFlow is a pnpm monorepo. Everything runs locally with Docker Compose
(`infra/docker-compose.yml`).

```mermaid
flowchart TD
  GH[GitHub / simulator send.js] -->|signed webhook| API[apps/api: NestJS<br/>HMAC check, rate limit, delivery-id dedupe]
  API -->|payload| PG[(PostgreSQL + TimescaleDB)]
  API -->|delivery id only| Q[(Redis / BullMQ)]
  Q --> W[apps/worker<br/>normalize, store, dead letters]
  W --> PG
  SIM[simulator load.js / live.js] -->|metrics| PG
  W -->|scan schedule| D[services/detector<br/>gRPC, median/MAD]
  D -->|reads metrics| PG
  D -->|anomalies| W
  W -->|incident| C[Correlation engine<br/>5 weighted signals]
  C -->|ranked suspects| PG
  C --> L[LLM copilot<br/>citation validation]
  L -->|summary| PG
  API -->|REST + WS /stream, JWT| WEB[apps/web: Next.js dashboard]
```

## Components

| Path | Role |
|---|---|
| `apps/api` | `POST /webhooks/github`, REST endpoints, WebSocket `/stream`, DLQ replay. Verifies `X-Hub-Signature-256`, stores the delivery, enqueues its id. |
| `apps/worker` | BullMQ consumer: normalizes events into `events` / `deployments`, writes `dead_letters` on final failure. Runs the detection scheduler, the correlation engine and the copilot. |
| `services/detector` | gRPC `DetectAnomalies`: rolling median/MAD over TimescaleDB series. |
| `apps/web` | Dashboard: overview, incidents, suspect ranking with score breakdown, AI summary, timeline, DLQ. |
| `simulator` | Synthetic services, metrics, webhook events, fault scenarios and ground truth. |
| `eval` | Detection, correlation and AI evaluations; they write `docs/benchmarks.md`. |
| `config` | `services.yaml` (path patterns, dependencies) used for overlap and blast-radius scoring. |

## Incident flow

1. A webhook arrives. The API checks the HMAC (constant time), inserts the
   delivery under a unique `delivery_id`, and enqueues a job whose id is the
   delivery id. A duplicate delivery returns 200 and is not enqueued again.
2. The worker loads the payload from Postgres, normalizes it, and writes the
   event and deployment rows. Final failures go to `dead_letters`, which the
   dashboard can replay.
3. The scheduler asks the detector to scan recent metrics. Each anomaly gets a
   deterministic `dedupe_key` (service, metric, onset window) and opens or
   joins an incident (`incidents.dedupe_key` is unique).
4. The correlation engine scores every deployment in the 2-hour lookback and
   stores ranked suspects with a per-signal breakdown.
5. The copilot sends the top suspects, breakdowns, timeline and anomaly
   evidence to the LLM, validates the JSON and its citations, and stores the
   summary with `validated` true or false.
6. The API pushes updates over the WebSocket to subscribed, authorized clients.
