/**
 * Detection precision / recall against simulator ground truth.
 *
 * Reads detected anomalies from the database (written by the worker's
 * one-shot scan) and compares them with ground_truth.json.
 *
 *   node dist/detection/evaluate.js [--tolerance-min 5] [--no-write]
 *
 * Matching: a detection matches a labeled effect when service and metric are
 * equal and |detected onset - labeled onset| <= tolerance. Labeled effects are
 * each scenario's expected anomaly (primary) plus its secondary effects
 * (dependents and correlated metrics). Matching is one-to-one, nearest first;
 * a second detection of an already matched effect is a false positive.
 * Every detection inside a harmless_deployment window is a false positive.
 */
import * as fs from 'fs';
import { Pool } from 'pg';
import * as path from 'path';
import {
  GROUND_TRUTH,
  RESULTS_DIR,
  TUNING_SEED,
  arg,
  detectorOptions,
  optionsTable,
  requireDatabaseUrl,
  writeSection,
} from './report';

interface Effect {
  scenario: string;
  faultType: string;
  kind: 'primary' | 'secondary';
  service: string;
  metric: string;
  onset: number;
  matched: Detection | null;
}

interface Detection {
  id: string;
  service: string;
  metric: string;
  onset: number;
  score: number;
  threshold: number | null;
  matched: Effect | null;
}

interface Scenario {
  scenario_id: string;
  fault_type: string;
  window: { from: string; to: string };
  expected_anomaly: { service: string; metric: string; onset_at: string } | null;
  secondary_effects: { service: string; metric: string; onset_at: string }[];
}

const pct = (n: number, d: number) => (d === 0 ? 'n/a' : `${((100 * n) / d).toFixed(1)}%`);
const ratio = (n: number, d: number) => (d === 0 ? 0 : n / d);

async function main(): Promise<void> {
  const toleranceMin = Number(arg('--tolerance-min') ?? '5');
  if (!Number.isFinite(toleranceMin) || toleranceMin < 0) throw new Error('--tolerance-min must be a non-negative number');
  const tol = toleranceMin * 60_000;
  const gt = JSON.parse(fs.readFileSync(GROUND_TRUTH, 'utf8')) as { seed: number; start: string; end: string; scenarios: Scenario[] };

  const effects: Effect[] = [];
  for (const s of gt.scenarios) {
    if (s.expected_anomaly) {
      const e = s.expected_anomaly;
      effects.push({ scenario: s.scenario_id, faultType: s.fault_type, kind: 'primary', service: e.service, metric: e.metric, onset: Date.parse(e.onset_at), matched: null });
    }
    for (const e of s.secondary_effects) {
      effects.push({ scenario: s.scenario_id, faultType: s.fault_type, kind: 'secondary', service: e.service, metric: e.metric, onset: Date.parse(e.onset_at), matched: null });
    }
  }
  const harmless = gt.scenarios
    .filter((s) => s.fault_type === 'harmless_deployment')
    .map((s) => ({ id: s.scenario_id, from: Date.parse(s.window.from), to: Date.parse(s.window.to) }));

  const pool = new Pool({ connectionString: requireDatabaseUrl() });
  let detections: Detection[];
  let incidents: number;
  let linked: number;
  try {
    const { rows } = await pool.query<{ id: string; service: string; metric: string; onset_at: Date; score: number; threshold: string | null }>(
      `SELECT a.id, s.name AS service, a.metric, a.onset_at, a.score, a.evidence->>'threshold' AS threshold
         FROM anomalies a JOIN services s ON s.id = a.service_id
        WHERE a.onset_at >= $1 AND a.onset_at <= $2
        ORDER BY a.onset_at, a.id`,
      [gt.start, gt.end],
    );
    detections = rows.map((r) => ({
      id: String(r.id),
      service: r.service,
      metric: r.metric,
      onset: r.onset_at.getTime(),
      score: r.score,
      threshold: r.threshold === null ? null : Number(r.threshold),
      matched: null,
    }));
    const inc = await pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM incidents WHERE opened_at >= $1 AND opened_at <= $2',
      [gt.start, gt.end],
    );
    incidents = inc.rows[0]!.n;
    const lk = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM anomalies a JOIN incidents i ON i.id = a.incident_id
        WHERE a.dedupe_key <> i.dedupe_key AND a.onset_at >= $1 AND a.onset_at <= $2`,
      [gt.start, gt.end],
    );
    linked = lk.rows[0]!.n;
  } finally {
    await pool.end();
  }

  // One-to-one matching, closest pairs first.
  const pairs: { d: Detection; e: Effect; dt: number }[] = [];
  for (const d of detections) {
    for (const e of effects) {
      const dt = Math.abs(d.onset - e.onset);
      if (d.service === e.service && d.metric === e.metric && dt <= tol) pairs.push({ d, e, dt });
    }
  }
  pairs.sort((a, b) => a.dt - b.dt || (a.e.kind === 'primary' ? -1 : 1));
  for (const { d, e } of pairs) {
    if (d.matched || e.matched) continue;
    d.matched = e;
    e.matched = d;
  }

  const tp = detections.filter((d) => d.matched).length;
  const fp = detections.length - tp;
  const inHarmless = detections.filter((d) => harmless.some((h) => d.onset >= h.from && d.onset < h.to));
  const primary = effects.filter((e) => e.kind === 'primary');
  const secondary = effects.filter((e) => e.kind === 'secondary');
  const primaryHit = primary.filter((e) => e.matched).length;
  const secondaryHit = secondary.filter((e) => e.matched).length;
  const precision = ratio(tp, detections.length);
  const recall = ratio(primaryHit, primary.length);
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  const delays = primary.filter((e) => e.matched).map((e) => (e.matched!.onset - e.onset) / 1000);
  const meanDelay = delays.reduce((s, x) => s + x, 0) / Math.max(1, delays.length);
  const maxDelay = delays.length ? Math.max(...delays.map(Math.abs)) : 0;

  const byType = new Map<string, { n: number; hit: number }>();
  for (const e of primary) {
    const t = byType.get(e.faultType) ?? { n: 0, hit: 0 };
    t.n++;
    if (e.matched) t.hit++;
    byType.set(e.faultType, t);
  }
  const thresholds = [...new Set(detections.map((d) => d.threshold))];
  const opts = detectorOptions();
  const missed = primary.filter((e) => !e.matched);
  const fps = detections.filter((d) => !d.matched);

  const body = `## Detection quality

Produced by \`eval/detection/evaluate.ts\` on ${new Date().toISOString().slice(0, 10)}.

- Dataset: simulator seed **${gt.seed}**, ${gt.start} to ${gt.end}, 15 s resolution,
  ${gt.scenarios.length} scenarios (${primary.length} incidents, ${harmless.length} harmless deployments).
- Detections: anomalies rows from the worker one-shot scan (\`node apps/worker/dist/scan-once.js\`).
- Onset tolerance: **${toleranceMin} min**. Matching is one-to-one; duplicate detections of one effect are false positives.
- True positive: a detection matching a scenario's expected anomaly or a labeled secondary effect.
  Recall counts expected (primary) anomalies only. Detections during harmless deployments are false positives.

| Metric | Value |
|---|---:|
| Detections (anomalies rows) | ${detections.length} |
| Incidents created | ${incidents} |
| Anomalies linked to an already open incident | ${linked} |
| True positives | ${tp} |
| False positives | ${fp} |
| False positives in harmless-deployment windows | ${inHarmless.length} |
| **Precision** | **${pct(tp, detections.length)}** |
| **Recall** (expected anomalies) | **${pct(primaryHit, primary.length)}** (${primaryHit}/${primary.length}) |
| F1 | ${f1.toFixed(3)} |
| Secondary effects detected | ${pct(secondaryHit, secondary.length)} (${secondaryHit}/${secondary.length}) |
| Mean onset error (detected - labeled), expected anomalies | ${meanDelay.toFixed(1)} s |
| Max absolute onset error | ${maxDelay.toFixed(0)} s |

Recall by fault type:

| Fault type | Detected |
|---|---:|
${[...byType.entries()].map(([t, v]) => `| ${t} | ${v.hit}/${v.n} |`).join('\n')}

${missed.length ? `Missed expected anomalies: ${missed.map((e) => `${e.scenario} (${e.service} ${e.metric})`).join(', ')}.` : 'Missed expected anomalies: none.'}
${fps.length ? `False positives: ${fps.map((d) => `${d.service} ${d.metric} at ${new Date(d.onset).toISOString()}`).join('; ')}.` : 'False positives: none.'}

Detector settings (threshold recorded in the anomalies rows: ${thresholds.join(', ') || 'n/a'}):

${optionsTable(opts)}

Undetected secondary effects do not count against recall.

Caveat: faults are clean ramps on stationary synthetic noise, and the default
settings were chosen while looking at this dataset. Expect lower precision and
recall on real traffic.`;

  console.log(body);
  if (process.argv.includes('--no-write')) return;

  const summary: SeedResult = {
    seed: gt.seed,
    toleranceMin,
    scenarios: gt.scenarios.length,
    detections: detections.length,
    incidents,
    tp,
    fp,
    harmlessFp: inHarmless.length,
    primaryHit,
    primaryN: primary.length,
    secondaryHit,
    secondaryN: secondary.length,
    meanDelayS: Number(meanDelay.toFixed(1)),
    threshold: opts.threshold,
  };
  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  fs.writeFileSync(path.join(RESULTS_DIR, `seed-${gt.seed}.json`), `${JSON.stringify(summary, null, 2)}\n`);
  if (gt.seed === TUNING_SEED) writeSection('detection-quality', body);
  writeSection('detection-held-out', heldOutSection());
}

interface SeedResult {
  seed: number;
  toleranceMin: number;
  scenarios: number;
  detections: number;
  incidents: number;
  tp: number;
  fp: number;
  harmlessFp: number;
  primaryHit: number;
  primaryN: number;
  secondaryHit: number;
  secondaryN: number;
  meanDelayS: number;
  threshold: number;
}

/** Table over every eval/detection/results/seed-*.json, tuning seed first. */
function heldOutSection(): string {
  const results = fs
    .readdirSync(RESULTS_DIR)
    .filter((f) => /^seed-\d+\.json$/.test(f))
    .map((f) => JSON.parse(fs.readFileSync(path.join(RESULTS_DIR, f), 'utf8')) as SeedResult)
    .sort((a, b) => (a.seed === TUNING_SEED ? -1 : b.seed === TUNING_SEED ? 1 : a.seed - b.seed));
  const rows = results.map(
    (r) =>
      `| ${r.seed}${r.seed === TUNING_SEED ? ' (tuning)' : ' (held out)'} | ${r.detections} | ${r.incidents} | ${r.tp} | ${r.fp} | ${r.harmlessFp} | ${pct(r.tp, r.detections)} | ${pct(r.primaryHit, r.primaryN)} (${r.primaryHit}/${r.primaryN}) | ${r.secondaryHit}/${r.secondaryN} | ${r.meanDelayS} s |`,
  );
  return `## Detection quality: held-out seeds

The detector settings were **tuned on seed ${TUNING_SEED}** and left unchanged for the
other seeds. Each row is a fresh dataset (\`generate.js --seed N --start 2025-01-06T00:00:00Z\`),
loaded, scanned with the worker one-shot scan, and evaluated the same way as above
(onset tolerance ${results[0]?.toleranceMin ?? 5} min). Raw numbers: \`eval/detection/results/seed-N.json\`.

| Seed | Detections | Incidents | TP | FP | FP in harmless windows | Precision | Recall | Secondary | Mean onset error |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
${rows.join('\n')}

These are still synthetic datasets from the same generator, so held-out seeds
test sensitivity to noise and fault placement, not to real traffic.`;
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : 'evaluation failed');
  process.exit(1);
});
