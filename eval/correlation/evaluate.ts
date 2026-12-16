/**
 * Correlation accuracy (Top-1 / Top-3) against simulator ground truth.
 *
 * Reads incidents and suspects from the database (written by the worker's
 * one-shot scan and `correlate-once.js --replace`) and compares them with
 * ground_truth.json.
 *
 *   node dist/correlation/evaluate.js [--tolerance-min 5] [--no-write]
 *
 * Incident matching is the same as the detection evaluation: an incident
 * matches a labeled effect when service and metric are equal and the onset
 * is within the tolerance (one-to-one, nearest first). The effect a
 * scenario's expected anomaly matches is its primary incident; secondary
 * effects give secondary incidents.
 *
 * Scoring: the engine answers "deployment" when the top suspect's score is at
 * or above the threshold stored in the suspects breakdown, else "no
 * deployment". Top-1: answer is "deployment" and the top suspect is the
 * causal deployment. Top-3: answer is "deployment" and the causal deployment
 * is ranked 1-3. A case with no causal deployment is correct (Top-1 and
 * Top-3) only when the answer is "no deployment".
 */
import * as fs from 'fs';
import * as path from 'path';
import { Pool } from 'pg';
import { GROUND_TRUTH, REPO_ROOT, TUNING_SEED, arg, requireDatabaseUrl, writeSection } from '../detection/report';

const RESULTS_DIR = path.join(REPO_ROOT, 'eval', 'correlation', 'results');

interface Ref {
  deployment_id: number;
  sha: string;
  delivery_id: string;
}
interface Scenario {
  scenario_id: string;
  fault_type: string;
  window: { from: string; to: string };
  causal_deployment: Ref | null;
  decoy_deployments: Ref[];
  background_deployments: Ref[];
  expected_anomaly: { service: string; metric: string; onset_at: string } | null;
  secondary_effects: { service: string; metric: string; onset_at: string }[];
}
interface GroundTruth {
  seed: number;
  start: string;
  end: string;
  scenarios: Scenario[];
}

interface Suspect {
  deliveryId: string;
  score: number;
  startedAt: number;
}
interface Incident {
  id: string;
  service: string;
  metric: string;
  onset: number;
  suspects: Suspect[];
  threshold: number | null;
  matched: Effect | null;
}
interface Effect {
  scenario: Scenario;
  kind: 'primary' | 'secondary';
  service: string;
  metric: string;
  onset: number;
  incident: Incident | null;
}

interface Verdict {
  scenario: string;
  faultType: string;
  kind: 'primary' | 'secondary';
  incidentId: string | null;
  hasCause: boolean;
  answer: 'deployment' | 'no_deployment' | 'not_detected';
  causalRank: number | null;
  topScore: number | null;
  causalScore: number | null;
  candidates: number;
  top1: boolean;
  top3: boolean;
}

const pct = (n: number, d: number) => (d === 0 ? 'n/a' : `${((100 * n) / d).toFixed(1)}%`);
const f3 = (x: number | null) => (x === null ? '-' : x.toFixed(3));

function verdict(e: Effect): Verdict {
  const s = e.scenario;
  const causal = s.causal_deployment?.delivery_id ?? null;
  const inc = e.incident;
  const base = { scenario: s.scenario_id, faultType: s.fault_type, kind: e.kind, hasCause: causal !== null };
  if (!inc) {
    return { ...base, incidentId: null, answer: 'not_detected', causalRank: null, topScore: null, causalScore: null, candidates: 0, top1: false, top3: false };
  }
  const top = inc.suspects[0] ?? null;
  const threshold = inc.threshold ?? 0;
  const answer = top !== null && top.score >= threshold ? 'deployment' : 'no_deployment';
  const idx = causal === null ? -1 : inc.suspects.findIndex((x) => x.deliveryId === causal);
  const rank = idx >= 0 ? idx + 1 : null;
  const ok = causal === null ? answer === 'no_deployment' : null;
  return {
    ...base,
    incidentId: inc.id,
    answer,
    causalRank: rank,
    topScore: top?.score ?? null,
    causalScore: idx >= 0 ? inc.suspects[idx]!.score : null,
    candidates: inc.suspects.length,
    top1: ok ?? (answer === 'deployment' && rank === 1),
    top3: ok ?? (answer === 'deployment' && rank !== null && rank <= 3),
  };
}

function tally(vs: readonly Verdict[]): { n: number; top1: number; top3: number } {
  return { n: vs.length, top1: vs.filter((v) => v.top1).length, top3: vs.filter((v) => v.top3).length };
}

const tallyCells = (t: { n: number; top1: number; top3: number }) =>
  `${t.n} | ${pct(t.top1, t.n)} (${t.top1}/${t.n}) | ${pct(t.top3, t.n)} (${t.top3}/${t.n})`;

interface SeedResult {
  seed: number;
  toleranceMin: number;
  threshold: number | null;
  primaryWithCause: { n: number; top1: number; top3: number };
  noCause: { n: number; top1: number; top3: number };
  competing: { n: number; top1: number; top3: number };
  secondary: { n: number; top1: number; top3: number };
  harmless: { scenarios: number; incidentsInWindow: number; blamedTop1: number };
  unmatchedIncidents: number;
  notDetected: number;
}

async function main(): Promise<void> {
  const toleranceMin = Number(arg('--tolerance-min') ?? '5');
  if (!Number.isFinite(toleranceMin) || toleranceMin < 0) throw new Error('--tolerance-min must be a non-negative number');
  const tol = toleranceMin * 60_000;
  const gt = JSON.parse(fs.readFileSync(GROUND_TRUTH, 'utf8')) as GroundTruth;

  const pool = new Pool({ connectionString: requireDatabaseUrl() });
  let incidents: Incident[];
  let settings: { weights: Record<string, number>; lookbackMs: unknown; tauMs: unknown } | null = null;
  try {
    const inc = await pool.query<{ id: string; service: string; metric: string; opened_at: Date }>(
      `SELECT i.id, s.name AS service, a.metric, i.opened_at
         FROM incidents i
         JOIN anomalies a ON a.incident_id = i.id AND a.dedupe_key = i.dedupe_key
         JOIN services s ON s.id = i.service_id
        WHERE i.opened_at >= $1 AND i.opened_at <= $2
        ORDER BY i.opened_at, i.id`,
      [gt.start, gt.end],
    );
    const sus = await pool.query<{ incident_id: string; delivery_id: string; score: number; breakdown: Record<string, any> }>(
      `SELECT s.incident_id, e.delivery_id, s.score, s.breakdown
         FROM suspects s JOIN events e ON e.id = s.event_id
        WHERE s.incident_id = ANY($1::bigint[])
        ORDER BY s.incident_id, (s.breakdown->>'rank')::int`,
      [inc.rows.map((r) => r.id)],
    );
    const byIncident = new Map<string, typeof sus.rows>();
    for (const r of sus.rows) {
      const k = String(r.incident_id);
      byIncident.set(k, [...(byIncident.get(k) ?? []), r]);
    }
    incidents = inc.rows.map((r) => {
      const rows = byIncident.get(String(r.id)) ?? [];
      const first = rows[0]?.breakdown;
      if (first && !settings) {
        const signals = first.signals as Record<string, { weight: number; detail: Record<string, unknown> }>;
        settings = {
          weights: Object.fromEntries(Object.entries(signals).map(([k, v]) => [k, v.weight])),
          lookbackMs: signals.temporal?.detail.lookback_ms,
          tauMs: signals.temporal?.detail.tau_ms,
        };
      }
      return {
        id: String(r.id),
        service: r.service,
        metric: r.metric,
        onset: r.opened_at.getTime(),
        suspects: rows.map((x) => ({ deliveryId: x.delivery_id, score: x.score, startedAt: Date.parse(x.breakdown.change?.started_at) })),
        threshold: typeof first?.threshold === 'number' ? first.threshold : null,
        matched: null,
      };
    });
  } finally {
    await pool.end();
  }

  const effects: Effect[] = [];
  for (const s of gt.scenarios) {
    if (s.expected_anomaly) {
      const e = s.expected_anomaly;
      effects.push({ scenario: s, kind: 'primary', service: e.service, metric: e.metric, onset: Date.parse(e.onset_at), incident: null });
    }
    for (const e of s.secondary_effects) {
      effects.push({ scenario: s, kind: 'secondary', service: e.service, metric: e.metric, onset: Date.parse(e.onset_at), incident: null });
    }
  }
  const pairs: { i: Incident; e: Effect; dt: number }[] = [];
  for (const i of incidents) {
    for (const e of effects) {
      const dt = Math.abs(i.onset - e.onset);
      if (i.service === e.service && i.metric === e.metric && dt <= tol) pairs.push({ i, e, dt });
    }
  }
  pairs.sort((a, b) => a.dt - b.dt || (a.e.kind === 'primary' ? -1 : 1));
  for (const { i, e } of pairs) {
    if (i.matched || e.incident) continue;
    i.matched = e;
    e.incident = i;
  }

  const primary = effects.filter((e) => e.kind === 'primary').map(verdict);
  const secondary = effects.filter((e) => e.kind === 'secondary' && e.incident).map(verdict);
  const withCause = primary.filter((v) => v.hasCause);
  const noCause = primary.filter((v) => !v.hasCause);
  const competing = primary.filter((v) => v.faultType === 'competing_deployments');
  const unmatched = incidents.filter((i) => !i.matched);
  const threshold = incidents.find((i) => i.threshold !== null)?.threshold ?? null;

  // Harmless deployments: incidents in their window, and how often a harmless
  // deployment was the engine's answer for any incident.
  const harmlessScenarios = gt.scenarios.filter((s) => s.fault_type === 'harmless_deployment');
  const harmlessIds = new Set(harmlessScenarios.flatMap((s) => s.decoy_deployments.map((d) => d.delivery_id)));
  const answered = (i: Incident) => i.suspects[0] !== undefined && i.suspects[0].score >= (i.threshold ?? 0);
  const harmlessRows = harmlessScenarios.map((s) => {
    const from = Date.parse(s.window.from);
    const to = Date.parse(s.window.to);
    const inWindow = incidents.filter((i) => i.onset >= from && i.onset < to);
    const ids = new Set(s.decoy_deployments.map((d) => d.delivery_id));
    const blamed = incidents.filter((i) => answered(i) && ids.has(i.suspects[0]!.deliveryId));
    return { id: s.scenario_id, inWindow: inWindow.length, blamed: blamed.length };
  });
  const blamedHarmless = incidents.filter((i) => answered(i) && harmlessIds.has(i.suspects[0]!.deliveryId)).length;

  // Competing deployments: was the decoy closer to onset than the causal deployment?
  const competingRows = competing.map((v) => {
    const s = gt.scenarios.find((x) => x.scenario_id === v.scenario)!;
    const inc = effects.find((e) => e.kind === 'primary' && e.scenario === s)!.incident;
    const at = (id: string | undefined) => inc?.suspects.find((x) => x.deliveryId === id)?.startedAt ?? null;
    const c = at(s.causal_deployment?.delivery_id);
    const d = at(s.decoy_deployments[0]?.delivery_id);
    const decoyRank = inc ? inc.suspects.findIndex((x) => x.deliveryId === s.decoy_deployments[0]?.delivery_id) + 1 || null : null;
    const closer = c !== null && d !== null ? (d > c ? 'decoy' : 'causal') : '-';
    return { v, closer, decoyRank, gapMin: c !== null && d !== null ? Math.abs(d - c) / 60_000 : null };
  });

  const byType = new Map<string, Verdict[]>();
  for (const v of withCause) byType.set(v.faultType, [...(byType.get(v.faultType) ?? []), v]);

  const row = (v: Verdict) =>
    `| ${v.scenario} | ${v.faultType} | ${v.incidentId ?? '-'} | ${v.candidates} | ${v.answer} | ${v.causalRank ?? '-'} | ${f3(v.causalScore)} | ${f3(v.topScore)} | ${v.top1 ? 'yes' : 'no'} | ${v.top3 ? 'yes' : 'no'} |`;
  const s = settings as { weights: Record<string, number>; lookbackMs: unknown; tauMs: unknown } | null;
  const settingsLine = s
    ? `Weights ${Object.entries(s.weights).sort((a, b) => b[1] - a[1]).map(([k, w]) => `${k} ${w}`).join(', ')}; lookback ${Number(s.lookbackMs) / 60_000} min; tau ${Number(s.tauMs) / 60_000} min; threshold ${threshold}.`
    : 'No suspects rows found.';

  const body = `## Correlation accuracy
Produced by \`eval/correlation/evaluate.ts\` on ${new Date().toISOString().slice(0, 10)}.
- Dataset: simulator seed **${gt.seed}**, ${gt.start} to ${gt.end}, ${gt.scenarios.length} scenarios.
- Incidents: worker one-shot scan, then \`correlate-once.js --replace\` (onset order).
- Engine settings: ${settingsLine}
- Incident-to-scenario matching: service, metric and onset within **${toleranceMin} min** (same as detection).
- Top-1: the engine answers "deployment" and ranks the causal deployment first. Top-3: it answers
  "deployment" and the causal deployment is in ranks 1-3. Missed (undetected) incidents count as wrong.

| Group (primary incident per scenario) | Cases | Top-1 | Top-3 |
|---|---:|---:|---:|
| All scenarios with a causal deployment | ${tallyCells(tally(withCause))} |
${[...byType.entries()].map(([t, vs]) => `| ${t} | ${tallyCells(tally(vs))} |`).join('\n')}

No causal deployment (correct only when the engine answers "no deployment"):

| Group | Cases | Top-1 | Top-3 |
|---|---:|---:|---:|
| No causal deployment | ${tallyCells(tally(noCause))} |

Secondary incidents (opened by a labeled secondary effect; scored against the same scenario's cause):

| Group | Cases | Top-1 | Top-3 |
|---|---:|---:|---:|
| Secondary incidents | ${tallyCells(tally(secondary))} |

Competing deployments (two deploys minutes apart, one causal):

| Scenario | Closer to onset | Gap | Causal rank | Decoy rank | Top-1 |
|---|---|---:|---:|---:|---|
${competingRows.map((c) => `| ${c.v.scenario} | ${c.closer} | ${c.gapMin === null ? '-' : `${c.gapMin.toFixed(1)} min`} | ${c.v.causalRank ?? '-'} | ${c.decoyRank ?? '-'} | ${c.v.top1 ? 'yes' : 'no'} |`).join('\n')}

Harmless deployments (no labeled incident; a harmless deployment should never be the answer):

| Scenario | Incidents opened in window | Times the harmless deployment was the answer |
|---|---:|---:|
${harmlessRows.map((h) => `| ${h.id} | ${h.inWindow} | ${h.blamed} |`).join('\n')}

Incidents not matching any labeled effect: ${unmatched.length}.

Per scenario (primary incident):

| Scenario | Fault type | Incident | Candidates | Answer | Causal rank | Causal score | Top score | Top-1 | Top-3 |
|---|---|---:|---:|---|---:|---:|---:|---|---|
${primary.map(row).join('\n')}

Caveat: synthetic data. File paths map cleanly to services, faults start minutes after the
causal deploy, and the simulator and the engine were written by the same team. The signal
weights are the project-definition defaults, not tuned on this data. Expect lower accuracy
on real incidents.`;

  console.log(body);
  if (process.argv.includes('--no-write')) return;

  const result: SeedResult = {
    seed: gt.seed,
    toleranceMin,
    threshold,
    primaryWithCause: tally(withCause),
    noCause: tally(noCause),
    competing: tally(competing),
    secondary: tally(secondary),
    harmless: { scenarios: harmlessScenarios.length, incidentsInWindow: harmlessRows.reduce((n, h) => n + h.inWindow, 0), blamedTop1: blamedHarmless },
    unmatchedIncidents: unmatched.length,
    notDetected: primary.filter((v) => v.answer === 'not_detected').length,
  };
  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  fs.writeFileSync(path.join(RESULTS_DIR, `seed-${gt.seed}.json`), `${JSON.stringify(result, null, 2)}\n`);
  if (gt.seed === TUNING_SEED) writeSection('correlation-accuracy', body);
  writeSection('correlation-held-out', heldOutSection());
}

function heldOutSection(): string {
  const results = fs
    .readdirSync(RESULTS_DIR)
    .filter((f) => /^seed-\d+\.json$/.test(f))
    .map((f) => JSON.parse(fs.readFileSync(path.join(RESULTS_DIR, f), 'utf8')) as SeedResult)
    .sort((a, b) => (a.seed === TUNING_SEED ? -1 : b.seed === TUNING_SEED ? 1 : a.seed - b.seed));
  const t = (x: { n: number; top1: number; top3: number }) => `${x.top1}/${x.n} | ${x.top3}/${x.n}`;
  const rows = results.map(
    (r) =>
      `| ${r.seed}${r.seed === TUNING_SEED ? ' (default seed)' : ' (held out)'} | ${pct(r.primaryWithCause.top1, r.primaryWithCause.n)} (${r.primaryWithCause.top1}/${r.primaryWithCause.n}) | ${pct(r.primaryWithCause.top3, r.primaryWithCause.n)} (${r.primaryWithCause.top3}/${r.primaryWithCause.n}) | ${t(r.competing)} | ${r.noCause.top1}/${r.noCause.n} | ${t(r.secondary)} | ${r.harmless.incidentsInWindow} | ${r.harmless.blamedTop1} | ${r.unmatchedIncidents} |`,
  );
  return `## Correlation accuracy: held-out seeds
Same engine settings for every seed. Each row is a fresh dataset
(\`generate.js --seed N --start 2025-01-06T00:00:00Z\`), loaded, sent through the API and
worker, scanned, correlated and evaluated as above. Raw numbers: \`eval/correlation/results/seed-N.json\`.

| Seed | Top-1 (causal deployment) | Top-3 (causal deployment) | Competing Top-1 | Competing Top-3 | No-cause correct | Secondary Top-1 | Secondary Top-3 | Incidents in harmless windows | Harmless deployment blamed | Unmatched incidents |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
${rows.join('\n')}

Held-out seeds come from the same generator, so they test sensitivity to noise, timing
and file choice, not to real traffic.`;
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : 'evaluation failed');
  process.exit(1);
});
