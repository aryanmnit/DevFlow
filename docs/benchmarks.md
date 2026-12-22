# Benchmarks

Measured results only. All numbers below come from the **synthetic** simulator
dataset and are not production performance. Each section is rewritten by the
script named in it.

<!-- detection-quality:start -->
## Detection quality

Produced by `eval/detection/evaluate.ts` on 2026-12-19.

- Dataset: simulator seed **42**, 2025-01-06T00:00:00Z to 2025-01-08T07:00:00Z, 15 s resolution,
  26 scenarios (22 incidents, 4 harmless deployments).
- Detections: anomalies rows from the worker one-shot scan (`node apps/worker/dist/scan-once.js`).
- Onset tolerance: **5 min**. Matching is one-to-one; duplicate detections of one effect are false positives.
- True positive: a detection matching a scenario's expected anomaly or a labeled secondary effect.
  Recall counts expected (primary) anomalies only. Detections during harmless deployments are false positives.

| Metric | Value |
|---|---:|
| Detections (anomalies rows) | 38 |
| Incidents created | 38 |
| Anomalies linked to an already open incident | 0 |
| True positives | 38 |
| False positives | 0 |
| False positives in harmless-deployment windows | 0 |
| **Precision** | **100.0%** |
| **Recall** (expected anomalies) | **100.0%** (22/22) |
| F1 | 1.000 |
| Secondary effects detected | 76.2% (16/21) |
| Mean onset error (detected - labeled), expected anomalies | 9.5 s |
| Max absolute onset error | 45 s |

Recall by fault type:

| Fault type | Detected |
|---|---:|
| bad_deployment | 5/5 |
| config_error | 4/4 |
| competing_deployments | 5/5 |
| slow_db_query | 4/4 |
| dependency_failure | 4/4 |

Missed expected anomalies: none.
False positives: none.

Detector settings (threshold recorded in the anomalies rows: 6):

| Setting | Meaning | Value | Default |
|---|---|---:|---:|
| `DETECTOR_WINDOW_MS` | Trailing baseline window | 3600000 | 3600000 |
| `DETECTOR_MIN_WINDOW_POINTS` | Minimum points in the window | 60 | 60 |
| `DETECTOR_THRESHOLD` | Score threshold | 6 | 6 |
| `DETECTOR_MIN_CONSECUTIVE` | Consecutive points above threshold | 4 | 4 |
| `DETECTOR_MERGE_GAP_POINTS` | Max gap merged into one anomaly | 8 | 8 |
| `DETECTOR_MAD_FLOOR_RATIO` | MAD floor, relative to median | 0.05 | 0.05 |
| `DETECTOR_MAD_FLOOR_ABS` | MAD floor, absolute | 0.0001 | 0.0001 |

Undetected secondary effects do not count against recall.

Caveat: faults are clean ramps on stationary synthetic noise, and the default
settings were chosen while looking at this dataset. Expect lower precision and
recall on real traffic.
<!-- detection-quality:end -->

<!-- detection-held-out:start -->
## Detection quality: held-out seeds

The detector settings were **tuned on seed 42** and left unchanged for the
other seeds. Each row is a fresh dataset (`generate.js --seed N --start 2025-01-06T00:00:00Z`),
loaded, scanned with the worker one-shot scan, and evaluated the same way as above
(onset tolerance 5 min). Raw numbers: `eval/detection/results/seed-N.json`.

| Seed | Detections | Incidents | TP | FP | FP in harmless windows | Precision | Recall | Secondary | Mean onset error |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 42 (tuning) | 38 | 38 | 38 | 0 | 0 | 100.0% | 100.0% (22/22) | 16/21 | 9.5 s |
| 7 (held out) | 38 | 38 | 38 | 0 | 0 | 100.0% | 100.0% (22/22) | 16/21 | 11.6 s |
| 1337 (held out) | 38 | 38 | 38 | 0 | 0 | 100.0% | 100.0% (22/22) | 16/21 | 16.4 s |

These are still synthetic datasets from the same generator, so held-out seeds
test sensitivity to noise and fault placement, not to real traffic.
<!-- detection-held-out:end -->

<!-- detector-throughput:start -->
## Detector throughput

Produced by `eval/detection/bench.ts` on 2026-12-16.

- Data: the loaded simulator metrics (seed 42), 8 series
  (4 services x 2 metrics), 105,600 points,
  2025-01-06T00:00:00.000Z to 2025-01-08T06:59:45.000Z.
- Machine: AMD Ryzen 5 7520U with Radeon Graphics, 8 logical CPUs, Node v22.17.0, win32.
  TimescaleDB in Docker on the same machine.
- 5 timed runs after one warm-up; the median is reported.

| Mode | Points processed / s (median) | Min | Max |
|---|---:|---:|---:|
| In-process `detect()` (CPU only) | 495,292 | 489,161 | 511,890 |
| gRPC `DetectAnomalies`, incl. DB read (105,600 points/run) | 198,877 | 172,402 | 204,395 |

The rolling window keeps a sorted array (O(w) insert/remove) and computes MAD
in O(w) by merging the deviations on each side of the median, so cost per point
grows linearly with the window size.

Settings:

| Setting | Meaning | Value | Default |
|---|---|---:|---:|
| `DETECTOR_WINDOW_MS` | Trailing baseline window | 3600000 | 3600000 |
| `DETECTOR_MIN_WINDOW_POINTS` | Minimum points in the window | 60 | 60 |
| `DETECTOR_THRESHOLD` | Score threshold | 6 | 6 |
| `DETECTOR_MIN_CONSECUTIVE` | Consecutive points above threshold | 4 | 4 |
| `DETECTOR_MERGE_GAP_POINTS` | Max gap merged into one anomaly | 8 | 8 |
| `DETECTOR_MAD_FLOOR_RATIO` | MAD floor, relative to median | 0.05 | 0.05 |
| `DETECTOR_MAD_FLOOR_ABS` | MAD floor, absolute | 0.0001 | 0.0001 |
<!-- detector-throughput:end -->



<!-- correlation-accuracy:start -->
## Correlation accuracy
Produced by `eval/correlation/evaluate.ts` on 2026-12-19.
- Dataset: simulator seed **42**, 2025-01-06T00:00:00Z to 2025-01-08T07:00:00Z, 26 scenarios.
- Incidents: worker one-shot scan, then `correlate-once.js --replace` (onset order).
- Engine settings: Weights temporal 0.35, service_overlap 0.3, change_risk 0.15, historical 0.1, blast_radius 0.1; lookback 120 min; tau 15 min; threshold 0.3.
- Incident-to-scenario matching: service, metric and onset within **5 min** (same as detection).
- Top-1: the engine answers "deployment" and ranks the causal deployment first. Top-3: it answers
  "deployment" and the causal deployment is in ranks 1-3. Missed (undetected) incidents count as wrong.

| Group (primary incident per scenario) | Cases | Top-1 | Top-3 |
|---|---:|---:|---:|
| All scenarios with a causal deployment | 21 | 95.2% (20/21) | 100.0% (21/21) |
| bad_deployment | 5 | 100.0% (5/5) | 100.0% (5/5) |
| config_error | 4 | 100.0% (4/4) | 100.0% (4/4) |
| competing_deployments | 5 | 80.0% (4/5) | 100.0% (5/5) |
| slow_db_query | 4 | 100.0% (4/4) | 100.0% (4/4) |
| dependency_failure | 3 | 100.0% (3/3) | 100.0% (3/3) |

No causal deployment (correct only when the engine answers "no deployment"):

| Group | Cases | Top-1 | Top-3 |
|---|---:|---:|---:|
| No causal deployment | 1 | 0.0% (0/1) | 0.0% (0/1) |

Secondary incidents (opened by a labeled secondary effect; scored against the same scenario's cause):

| Group | Cases | Top-1 | Top-3 |
|---|---:|---:|---:|
| Secondary incidents | 16 | 75.0% (12/16) | 93.8% (15/16) |

Competing deployments (two deploys minutes apart, one causal):

| Scenario | Closer to onset | Gap | Causal rank | Decoy rank | Top-1 |
|---|---|---:|---:|---:|---|
| scn_004 | decoy | 4.8 min | 1 | 2 | yes |
| scn_011 | causal | 2.2 min | 1 | 2 | yes |
| scn_013 | decoy | 4.6 min | 2 | 1 | no |
| scn_016 | causal | 3.1 min | 1 | 2 | yes |
| scn_024 | decoy | 6.7 min | 1 | 2 | yes |

Harmless deployments (no labeled incident; a harmless deployment should never be the answer):

| Scenario | Incidents opened in window | Times the harmless deployment was the answer |
|---|---:|---:|
| scn_018 | 0 | 0 |
| scn_019 | 0 | 0 |
| scn_021 | 0 | 0 |
| scn_023 | 0 | 0 |

Incidents not matching any labeled effect: 0.

Per scenario (primary incident):

| Scenario | Fault type | Incident | Candidates | Answer | Causal rank | Causal score | Top score | Top-1 | Top-3 |
|---|---|---:|---:|---|---:|---:|---:|---|---|
| scn_001 | bad_deployment | 18 | 2 | deployment | 1 | 0.638 | 0.638 | yes | yes |
| scn_002 | config_error | 7 | 2 | deployment | 1 | 0.757 | 0.757 | yes | yes |
| scn_003 | bad_deployment | 19 | 3 | deployment | 1 | 0.643 | 0.643 | yes | yes |
| scn_004 | competing_deployments | 8 | 4 | deployment | 1 | 0.642 | 0.642 | yes | yes |
| scn_005 | slow_db_query | 3 | 2 | deployment | 1 | 0.682 | 0.682 | yes | yes |
| scn_006 | dependency_failure | 9 | 2 | deployment | 1 | 0.750 | 0.750 | yes | yes |
| scn_007 | config_error | 20 | 3 | deployment | 1 | 0.832 | 0.832 | yes | yes |
| scn_008 | bad_deployment | 28 | 2 | deployment | 1 | 0.659 | 0.659 | yes | yes |
| scn_009 | dependency_failure | 1 | 3 | deployment | 1 | 0.765 | 0.765 | yes | yes |
| scn_010 | slow_db_query | 4 | 3 | deployment | 1 | 0.702 | 0.702 | yes | yes |
| scn_011 | competing_deployments | 21 | 3 | deployment | 1 | 0.763 | 0.763 | yes | yes |
| scn_012 | bad_deployment | 30 | 2 | deployment | 1 | 0.735 | 0.735 | yes | yes |
| scn_013 | competing_deployments | 31 | 4 | deployment | 2 | 0.740 | 0.824 | no | yes |
| scn_014 | config_error | 32 | 5 | deployment | 1 | 0.858 | 0.858 | yes | yes |
| scn_015 | dependency_failure | 10 | 2 | deployment | 1 | 0.691 | 0.691 | yes | yes |
| scn_016 | competing_deployments | 11 | 3 | deployment | 1 | 0.778 | 0.778 | yes | yes |
| scn_017 | slow_db_query | 5 | 2 | deployment | 1 | 0.762 | 0.762 | yes | yes |
| scn_020 | slow_db_query | 6 | 3 | deployment | 1 | 0.801 | 0.801 | yes | yes |
| scn_022 | bad_deployment | 12 | 2 | deployment | 1 | 0.775 | 0.775 | yes | yes |
| scn_024 | competing_deployments | 13 | 4 | deployment | 1 | 0.660 | 0.660 | yes | yes |
| scn_025 | config_error | 34 | 2 | deployment | 1 | 0.852 | 0.852 | yes | yes |
| scn_026 | dependency_failure | 2 | 2 | deployment | - | - | 0.319 | no | no |

Caveat: synthetic data. File paths map cleanly to services, faults start minutes after the
causal deploy, and the simulator and the engine were written by the same team. The signal
weights are the project-definition defaults, not tuned on this data. Expect lower accuracy
on real incidents.
<!-- correlation-accuracy:end -->

<!-- correlation-held-out:start -->
## Correlation accuracy: held-out seeds
Same engine settings for every seed. Each row is a fresh dataset
(`generate.js --seed N --start 2025-01-06T00:00:00Z`), loaded, sent through the API and
worker, scanned, correlated and evaluated as above. Raw numbers: `eval/correlation/results/seed-N.json`.

| Seed | Top-1 (causal deployment) | Top-3 (causal deployment) | Competing Top-1 | Competing Top-3 | No-cause correct | Secondary Top-1 | Secondary Top-3 | Incidents in harmless windows | Harmless deployment blamed | Unmatched incidents |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 42 (default seed) | 95.2% (20/21) | 100.0% (21/21) | 4/5 | 5/5 | 0/1 | 12/16 | 15/16 | 0 | 0 | 0 |
| 7 (held out) | 90.5% (19/21) | 100.0% (21/21) | 3/5 | 5/5 | 0/1 | 8/16 | 15/16 | 0 | 0 | 0 |
| 1337 (held out) | 90.5% (19/21) | 100.0% (21/21) | 3/5 | 5/5 | 0/1 | 9/16 | 15/16 | 0 | 0 | 0 |

Held-out seeds come from the same generator, so they test sensitivity to noise, timing
and file choice, not to real traffic.
<!-- correlation-held-out:end -->

## Replay and chaos test

Written by hand from `pnpm test:e2e` (`apps/worker/e2e/replay.e2e.ts`) on 2026-12-19,
Windows with Docker Desktop (Testcontainers: TimescaleDB pg16, Redis 7).

| Scenario | Result |
|---|---|
| One signed `deployment` delivery sent 1,000 times; worker SIGKILLed 4 times (once mid-job) | 1 x 202, 999 x 200 `duplicate`; **1** events row, **1** deployments row, **0** dead_letters rows; 19.2 s |
| Deployment without `sha` | Dead-lettered after 1 attempt, replayed via `POST /dlq/:id/replay`; two concurrent replays returned 202 and 409; 0 deployments rows |
| Database outage during an attempt | Retried with backoff (attemptsMade=2); 1 deployments row, 0 dead_letters rows |

Result: 6 passed, 1 skipped. The skipped test (`shutdown.e2e.ts`, graceful SIGTERM)
runs only on POSIX, because Node's SIGTERM on Windows is a hard kill.

## Load test (k6)

Written by hand from `scripts/load-test.ps1 -WebhookRate N` (k6 script
`eval/load/devflow.k6.js`) on 2026-12-21. Raw k6 summaries: `eval/load/results/2026-12-21-rate-N.json`.

- Stack: compose project `devflowbench` (db, redis, detector, one api, one worker with
  `WORKER_CONCURRENCY=1`), with `infra/docker-compose.loadtest.yml` raising
  `WEBHOOK_RATE_LIMIT` for that project only. Data: simulator seed 42 loaded, scanned and
  correlated first (38 incidents), so the reads hit populated tables.
- Machine: AMD Ryzen 5 7520U (8 logical CPUs), Windows, Docker Desktop 29.10 (VM: 8 CPUs,
  3.5 GiB). k6 (`grafana/k6`) ran in a container on the same compose network and machine.
- Load: 60 s of signed `push` webhooks at a constant arrival rate (GUID delivery ids,
  HMAC-SHA256 over the exact body), plus 20 read requests/s spread over `GET /incidents`,
  `/incidents/:id`, `/deployments`, `/services` and `/analytics` with a viewer JWT.
- Throughput: accepted (202) webhooks divided by the 60 s load phase. k6 caps in-flight
  requests (400 VUs for webhooks, 50 for reads); above about 85/s it dropped iterations
  instead of queueing them, so the offered 100/s and 200/s were not fully sent.
- WebSocket delivery: one client subscribed on `/stream` sends one webhook per second during
  the load and records the time from sending it to receiving the worker's `event` update
  carrying the same delivery id (HTTP + database + queue + worker + Redis pub/sub + WebSocket).

| Offered webhooks/s | Accepted webhooks/s | Non-202 | Webhook p50 | Webhook p95 | Webhook p99 | WS delivery p50 | WS delivery p95 | WS delivery max | WS updates missed |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 50 | 49.2 | 0 | 15 ms | 835 ms | 1,791 ms | 31 ms | 907 ms | 1,811 ms | 0 / 59 |
| 100 | 82.5 | 0 | 3,945 ms | 6,208 ms | 6,542 ms | 4,009 ms | 6,153 ms | 6,317 ms | 0 / 59 |
| 200 | 86.0 | 0 | 4,248 ms | 6,649 ms | 7,241 ms | 4,623 ms | 6,761 ms | 7,859 ms | 0 / 59 |

Read endpoints, p95 latency under the same load:

| Offered webhooks/s | `GET /incidents` | `GET /incidents/:id` | `GET /deployments` | `GET /services` | `GET /analytics` | Read errors |
|---:|---:|---:|---:|---:|---:|---:|
| 50 | 993 ms | 1,202 ms | 332 ms | 501 ms | 1,129 ms | 0 |
| 100 | 6,158 ms | 20,969 ms | 5,943 ms | 5,461 ms | 20,869 ms | 0 |
| 200 | 6,231 ms | 21,834 ms | 6,451 ms | 6,324 ms | 22,015 ms | 0 |

Every accepted webhook was processed: events rows equalled completed jobs, 0 failed jobs,
and the queue drained within 1.4 s of k6 finishing in every run. The worker kept up; the
single API process did not. In a 100/s probe, `docker stats` showed the api container at
about 93% CPU (one Node process) and the database at about 130%, so ingestion saturates at
roughly 85 webhooks/s on this machine, and read latency climbs with it because the same
process serves both. `GET /incidents/:id` and `/analytics` are the slowest reads.
Caveat: k6, the stack and Docker Desktop share one laptop, so these are lower bounds for
this setup, not capacity figures for a deployment.

## Limitations

Written by hand; not regenerated by the evaluation scripts.

- Correlation, no causal deployment: the one dependency-failure scenario with no
  causal deployment (an upstream service fails, a dependent's errors rise) is misattributed
  on all three seeds (42, 7, 1337). The engine answers "deployment" because a
  decoy deployment still scores above the 0.3 threshold (0.319 on seed 42).
- Labels: dependency-failure scenarios are labeled with the upstream service as
  the affected service, since it fails first and hardest and the incident opens
  there. Results before 2026-12-19 labeled the downstream dependent instead.
- Correlation weights are the project-definition defaults (0.35 / 0.30 / 0.15 /
  0.10 / 0.10). They were not tuned on this data.

<!-- ai-evaluation:start -->
## AI copilot evaluation

Produced by `eval/ai/evaluate.ts`. Raw numbers and per-case results: `eval/ai/results/seed-N-mock.json` and `seed-N-openai-<model>.json`.

Rows labeled "mock (pipeline check)" use the mock provider and are not AI accuracy.

Real-model runs:
- `openai/gpt-oss-120b via api.groq.com`: seeds 7, 42, 1337.

- Cases: the primary incident of each scenario, matched as in the correlation evaluation
  (service, metric, onset within 5 min). One copilot call per incident, sequentially.
- Engine Top-1: the engine answers "deployment" and ranks the causal deployment first
  (scenarios with a causal deployment).
- AI Top-1: a **validated** summary whose `likely_cause.suspect_id` is the causal deployment.
  Unparseable, schema-invalid, failed and unverified responses count as wrong.
- Agreement: `likely_cause.suspect_id` equals the engine's answer (top suspect at or above
  the threshold, else null), over stored summaries.
- Invalid citation rate: cited ids (and non-null suspect ids) not in the evidence allow-list.
- Unverified: summaries stored with `validated = false`.
- Schema-invalid, invalid JSON, provider errors: responses that failed (nothing stored).
  The schema is strict: exact keys at every level, no extra fields.
- No-cause: for the scenario with no causal deployment, whether the AI answered
  `suspect_id: null` or low confidence.
- Model: the name the gateway reported in its responses.

| Seed | Date | Provider / gateway | Model | Engine Top-1 | AI Top-1 | Agreement | Invalid citations | Unverified | Schema-invalid | Invalid JSON | Provider errors | No-cause: null or low |
|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|
| 42 | 2026-12-21 | mock (pipeline check) | mock | 95.2% (20/21) | 95.2% (20/21) | 100.0% (22/22) | 0.0% (0/66) | 0 | 0 | 0 | 0 | no |
| 7 | 2026-12-21 | mock (pipeline check) | mock | 90.5% (19/21) | 90.5% (19/21) | 100.0% (22/22) | 0.0% (0/66) | 0 | 0 | 0 | 0 | no |
| 1337 | 2026-12-22 | mock (pipeline check) | mock | 90.5% (19/21) | 90.5% (19/21) | 100.0% (22/22) | 0.0% (0/66) | 0 | 0 | 0 | 0 | no |
| 42 | 2026-12-21 | api.groq.com | openai/gpt-oss-120b | 95.2% (20/21) | 90.5% (19/21) | 100.0% (22/22) | 0.7% (1/135) | 1 | 0 | 0 | 0 | yes |
| 7 | 2026-12-21 | api.groq.com | openai/gpt-oss-120b | 90.5% (19/21) | 81.0% (17/21) | 100.0% (21/21) | 0.7% (1/146) | 1 | 1 | 0 | 0 | yes |
| 1337 | 2026-12-22 | api.groq.com | openai/gpt-oss-120b | 90.5% (19/21) | 81.0% (17/21) | 100.0% (19/19) | 0.8% (1/124) | 1 | 3 | 0 | 0 | no |

Caveat: synthetic data from the same simulator as the correlation evaluation.
<!-- ai-evaluation:end -->
