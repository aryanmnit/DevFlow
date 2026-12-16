import { ChangeFactory, type Change } from './changes';
import type { ServicesFile } from './config';
import { injectScenario, type Fault, type Scenario, type ScenarioType } from './fault-injector';
import { buildEvents, iso, type SimEvent } from './github-events';
import { expectedValues, formatMetricValue, generateMetrics, RESOLUTION_MS } from './metrics';
import { Rng } from './rng';

export const DEFAULT_SEED = 42;
export const DEFAULT_START = '2025-01-06T00:00:00Z';

const HOUR = 3_600_000;
const SLOT_MS = 2 * HOUR;
const WARMUP_MS = 2 * HOUR;
const COOLDOWN_MS = 1 * HOUR;

/** 26 scenarios: 22 incidents and 4 harmless deployments. */
const PLAN: [ScenarioType, number][] = [
  ['bad_deployment', 5],
  ['slow_db_query', 4],
  ['config_error', 4],
  ['dependency_failure', 4],
  ['competing_deployments', 5],
  ['harmless_deployment', 4],
];

export interface GenerateOptions {
  seed?: number;
  start?: string;
}

/** File name -> contents for everything written to simulator/data. */
export type GeneratedFiles = Record<
  'metrics.csv' | 'events.json' | 'deployments.csv' | 'incidents.json' | 'ground_truth.json',
  string
>;

function csvField(value: string | number): string {
  const s = String(value);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function csvRow(values: (string | number)[]): string {
  return values.map(csvField).join(',') + '\n';
}

function json(value: unknown): string {
  return JSON.stringify(value, null, 2) + '\n';
}

/** First 15 s tick at or after t. */
function tickAtOrAfter(t: number, start: number): number {
  return start + Math.ceil((t - start) / RESOLUTION_MS) * RESOLUTION_MS;
}

function round(v: number, digits: number): number {
  return Number(v.toFixed(digits));
}

/**
 * Deterministic: the same seed and start produce byte-identical files.
 * Uses no wall clock and no unseeded randomness.
 */
export function generate(config: ServicesFile, options: GenerateOptions = {}): GeneratedFiles {
  const seed = options.seed ?? DEFAULT_SEED;
  const startIso = options.start ?? DEFAULT_START;
  const start = Date.parse(startIso);
  if (!Number.isFinite(start) || start % RESOLUTION_MS !== 0) {
    throw new Error('start must be an ISO timestamp aligned to 15 s');
  }
  const rng = new Rng(seed);
  const factory = new ChangeFactory(rng);
  const services = config.services;

  const types = rng.shuffle(PLAN.flatMap(([type, n]) => Array.from({ length: n }, () => type)));
  const variantCount = new Map<ScenarioType, number>();
  const scenarios: Scenario[] = types.map((type, i) => {
    const variant = variantCount.get(type) ?? 0;
    variantCount.set(type, variant + 1);
    const id = `scn_${String(i + 1).padStart(3, '0')}`;
    return injectScenario({ rng, factory, services }, id, type, start + WARMUP_MS + i * SLOT_MS, SLOT_MS, variant);
  });
  const end = start + WARMUP_MS + scenarios.length * SLOT_MS + COOLDOWN_MS;

  const changes: Change[] = scenarios.flatMap((s) => s.changes);
  const faults: Fault[] = scenarios.flatMap((s) => s.faults);
  const events: SimEvent[] = buildEvents(rng, config.repository, changes);

  // metrics.csv
  const metricLines: string[] = ['time,service,name,value\n'];
  generateMetrics(rng, services.map((s) => s.name), start, end, faults, (row) => {
    metricLines.push(`${iso(row.time)},${row.service},${row.name},${formatMetricValue(row.name, row.value)}\n`);
  });

  // deployments.csv: what the correlation engine sees. No labels.
  const deliveryBySha = new Map<string, string>();
  for (const e of events) {
    if (e.event === 'deployment') {
      const d = e.payload.deployment as { sha: string };
      deliveryBySha.set(d.sha, e.delivery_id);
    }
  }
  const byDeploy = [...changes].sort((a, b) => a.deployAt - b.deployAt || a.prNumber - b.prNumber);
  let deployments = csvRow([
    'deployment_id', 'delivery_id', 'sha', 'environment', 'created_at', 'pr_number',
    'author', 'changed_files', 'additions', 'deletions', 'ci_conclusions',
  ]);
  for (const c of byDeploy) {
    deployments += csvRow([
      c.deploymentId,
      deliveryBySha.get(c.mergeSha) as string,
      c.mergeSha,
      'production',
      iso(c.deployAt),
      c.prNumber,
      c.author,
      c.files.map((f) => f.filename).join(';'),
      c.files.reduce((s, f) => s + f.additions, 0),
      c.files.reduce((s, f) => s + f.deletions, 0),
      c.checks.map((k) => `${k.name}:${k.conclusion}`).join(';'),
    ]);
  }

  const changeByKey = new Map(changes.map((c) => [c.key, c]));
  const ref = (key: string) => {
    const c = changeByKey.get(key) as Change;
    return { deployment_id: c.deploymentId, sha: c.mergeSha, delivery_id: deliveryBySha.get(c.mergeSha) as string };
  };

  // incidents.json: observable incident reports (service, metric, alert time). No causes.
  let incSeq = 0;
  const incidentIds = new Map<string, string>();
  const incidents = scenarios
    .filter((s) => s.affectedService !== null)
    .map((s) => {
      const id = `inc_${String(++incSeq).padStart(3, '0')}`;
      incidentIds.set(s.id, id);
      const primary = s.faults.find((f) => f.service === s.affectedService && f.metric === s.affectedMetric) as Fault;
      return {
        id,
        service: s.affectedService,
        metric: s.affectedMetric,
        reported_at: iso(tickAtOrAfter(primary.onset, start) + 4 * RESOLUTION_MS),
        window: { from: iso(s.slotStart), to: iso(s.slotEnd) },
      };
    });

  // ground_truth.json: evaluation labels. Only eval/ may read this file.
  const groundTruth = {
    note: 'Evaluation labels for synthetic data. Must not be used as detector or correlation input.',
    seed,
    start: startIso,
    end: iso(end),
    resolution_seconds: RESOLUTION_MS / 1000,
    scenarios: scenarios.map((s) => {
      const primary = s.faults.find((f) => f.service === s.affectedService && f.metric === s.affectedMetric);
      return {
        scenario_id: s.id,
        fault_type: s.type,
        incident_id: incidentIds.get(s.id) ?? null,
        description: s.description,
        window: { from: iso(s.slotStart), to: iso(s.slotEnd) },
        affected_service: s.affectedService,
        causal_service: s.causalService,
        causal_deployment: s.causalChangeKey ? ref(s.causalChangeKey) : null,
        decoy_deployments: s.decoyChangeKeys.map(ref),
        background_deployments: s.changes
          .filter((c) => c.key !== s.causalChangeKey && !s.decoyChangeKeys.includes(c.key))
          .map((c) => ref(c.key)),
        expected_anomaly: primary
          ? {
              service: primary.service,
              metric: primary.metric,
              onset_at: iso(tickAtOrAfter(primary.onset, start)),
              end_at: iso(tickAtOrAfter(primary.end + primary.recoverMs, start)),
              baseline: round(
                primary.metric === 'error_rate'
                  ? expectedValues(primary.service, primary.onset, []).errorRate
                  : expectedValues(primary.service, primary.onset, []).latencyMs,
                6,
              ),
              peak: round(
                primary.metric === 'error_rate'
                  ? expectedValues(primary.service, primary.end - 1, s.faults).errorRate
                  : expectedValues(primary.service, primary.end - 1, s.faults).latencyMs,
                6,
              ),
            }
          : null,
        secondary_effects: s.faults
          .filter((f) => f !== primary)
          .map((f) => ({ service: f.service, metric: f.metric, onset_at: iso(tickAtOrAfter(f.onset, start)) })),
      };
    }),
  };

  return {
    'metrics.csv': metricLines.join(''),
    'events.json': json(events),
    'deployments.csv': deployments,
    'incidents.json': json(incidents),
    'ground_truth.json': json(groundTruth),
  };
}
