# @devflow/simulator

Generates a labeled, synthetic dataset for DevFlow: GitHub webhook events,
service metrics, and fault scenarios with known causes.

> **All data here is synthetic.** Metrics, faults, and GitHub events are
> produced by a seeded random generator. Detection and correlation results
> measured on this data are not production performance and will likely be
> better than results on real incidents.

## Regenerate the data (seed 42)

From the repository root:

```sh
pnpm install
pnpm --filter @devflow/simulator build
node simulator/dist/generate.js --seed 42 --start 2025-01-06T00:00:00Z
```

This rewrites `metrics.csv`, `events.json`, `deployments.csv`,
`incidents.json`, and `ground_truth.json` in `simulator/data/`. The output is
byte-identical on every run.

## Commands

Build first: `pnpm --filter @devflow/simulator build`. Run from `simulator/`.
Seed, load, and send read `DATABASE_URL` / `GITHUB_WEBHOOK_SECRET` from the
environment (for example `node --env-file=../.env dist/seed.js`).

| Command | What it does |
|---|---|
| `node dist/generate.js [--seed N] [--start ISO] [--out DIR]` | Writes the dataset to `data/` (default seed 42, start `2025-01-06T00:00:00Z`) |
| `node dist/seed.js` | Upserts the repository and the services from `services.yaml` (idempotent) |
| `node dist/load.js [metrics.csv]` | Loads metrics into the `metrics` hypertable in 5,000-row multi-row inserts; replaces rows in the file's time range, so re-runs do not duplicate |
| `node dist/send.js [events.json]` | Posts each event to `WEBHOOK_URL` (default `http://localhost:$PORT/webhooks/github`) with a valid `X-Hub-Signature-256`. 202 = accepted, 200 = duplicate; 429/5xx are retried |

Run order: generate, seed, load, send (with the API and worker running).

## Files in `data/`

| File | Contents | Used by |
|---|---|---|
| `services.yaml` | Repository, services, `path_patterns`, `depends_on` | Seed, service-overlap scoring |
| `dependency-map.yaml` | Call-graph edges (must match `depends_on`) | Blast-radius scoring |
| `metrics.csv` | `error_rate` and `latency_p95_ms` per service every 15 s | Loader, anomaly detector |
| `events.json` | Webhook deliveries: `delivery_id` (GUID), `event`, `payload` | Sender |
| `deployments.csv` | Deployments with sha, files, line counts, CI conclusions | Correlation engine |
| `incidents.json` | Observable incident reports: service, metric, alert time | Incident processing |
| `ground_truth.json` | Fault type, causal deployment, decoys, expected anomaly | **Evaluation only** |

The generated files are deterministic (same seed and start give
byte-identical output) and gitignored; regenerate them as needed.

**Only code under `eval/` may read `ground_truth.json`.** It must never be an
input to the detector or correlation engine. A test fails if code under
`apps/`, `services/`, or `simulator/` references it (other than the generator
that writes it).

## Scenarios

26 scenarios in 2-hour slots after a 2-hour warm-up: 22 incidents and 4
harmless deployments. Every slot also has 1-2 harmless background changes
(code, docs, shared config, or migrations) as decoys.

| Type | Count | Fault |
|---|---:|---|
| `bad_deployment` | 5 | Code change raises a service's error rate to 4-9% |
| `slow_db_query` | 4 | Migration or query change raises database p95 latency 5-10x; dependents 1.8-3x |
| `config_error` | 4 | `.yaml`/`.env` change raises error rate to 15-35% within ~1 min |
| `dependency_failure` | 4 | Upstream (`user` or `database`) fails; a dependent's error rate rises. One case has no causal deployment |
| `competing_deployments` | 5 | Two deploys 2-7 min apart; only one is causal, and the decoy is sometimes the closer one |
| `harmless_deployment` | 4 | Deployment with no metric impact |

## Metric model

- Daily traffic curve: 0.55x at 02:00 UTC to 1.45x at 14:00 UTC.
- Error rate: errors per 15 s tick drawn from a normal approximation of a
  binomial over that tick's requests, so quiet hours are noisier.
- P95 latency: per-service baseline, scaled with traffic, with log-normal noise.
- Rare unlabeled one-point blips (error bursts, latency spikes).
- Faults ramp up over 10-150 s, hold 10-25 min, and recover over 1-4 min.

## Limitations

- Faults are clean step/ramp shapes on top of stationary noise; real
  incidents are messier and often have no single cause.
- Service ownership comes from a hand-written `services.yaml`.
- `pull_request.files` is a simulator extension: real `pull_request` webhooks
  do not include the file list (GitHub serves it from the "list pull request
  files" API). The other payload fields follow GitHub's webhook shapes but
  are a subset.
- No logs, traces, or rollbacks are simulated.
