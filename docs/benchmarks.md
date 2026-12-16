# Benchmarks

Measured results only. All numbers below come from the **synthetic** simulator
dataset and are not production performance. Each section is rewritten by the
script named in it.

<!-- detection-quality:start -->
## Detection quality

Produced by `eval/detection/evaluate.ts` on 2026-12-16.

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
| Mean onset error (detected - labeled), expected anomalies | 12.3 s |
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
| 42 (tuning) | 38 | 38 | 38 | 0 | 0 | 100.0% | 100.0% (22/22) | 16/21 | 12.3 s |
| 7 (held out) | 38 | 38 | 38 | 0 | 0 | 100.0% | 100.0% (22/22) | 16/21 | 17 s |
| 1337 (held out) | 38 | 38 | 38 | 0 | 0 | 100.0% | 100.0% (22/22) | 16/21 | 21.1 s |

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
