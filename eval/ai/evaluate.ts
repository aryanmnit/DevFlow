/**
 * AI copilot evaluation against simulator ground truth.
 *
 * For the primary incident of each scenario (matched as in
 * eval/correlation/evaluate.ts), runs the copilot once, sequentially, with
 * the provider from the environment (LLM_PROVIDER / LLM_API_KEY / LLM_BASE_URL
 * / LLM_MODEL; the mock when LLM_API_KEY is unset), and compares:
 *
 * - Engine Top-1: the engine answers "deployment" and ranks the causal deployment first.
 * - AI Top-1: a validated summary whose likely_cause.suspect_id is the causal deployment.
 *   Unparseable, schema-invalid, failed and unverified responses count as wrong.
 * - Agreement: likely_cause.suspect_id equals the engine's answer (its top suspect when it
 *   reaches the threshold, else null), over stored summaries.
 * - Invalid citation rate: cites (plus non-null suspect_ids) not in the evidence allow-list.
 * - The no-cause case: whether the AI answers null or low confidence.
 *
 * Writes a summary row to the database for every successful call, like the worker.
 *
 * Results go to results/seed-N-mock.json or results/seed-N-openai-<model>.json, so mock and real-model rows sit side by side.
 * --expect-provider openai|mock exits before any call if the environment resolves to another
 * provider (for example a missing LLM_API_KEY falling back to the mock).
 *
 *   node dist/ai/evaluate.js [--tolerance-min 5] [--expect-provider openai] [--no-write]
 */
import * as fs from 'fs';
import * as path from 'path';
import { Pool } from 'pg';
import { createProvider, eventIdFromCitation, IncidentCopilot, LlmError, loadLlmConfig, PgCopilotStore, type CopilotOutcome, type LlmProvider } from '@devflow/worker/dist/llm';
import { Logger } from '@devflow/worker/dist/logger';
import { GROUND_TRUTH, REPO_ROOT, arg, requireDatabaseUrl, writeSection } from '../detection/report';

const RESULTS_DIR = path.join(REPO_ROOT, 'eval', 'ai', 'results');

interface Ref {
  delivery_id: string;
}
interface Scenario {
  scenario_id: string;
  fault_type: string;
  causal_deployment: Ref | null;
  expected_anomaly: { service: string; metric: string; onset_at: string } | null;
  secondary_effects: { service: string; metric: string; onset_at: string }[];
}
interface GroundTruth {
  seed: number;
  start: string;
  end: string;
  scenarios: Scenario[];
}
interface Incident {
  id: string;
  service: string;
  metric: string;
  onset: number;
  /** Rank order. */
  suspects: { eventId: string; deliveryId: string; score: number }[];
  threshold: number | null;
  matched: boolean;
}
interface Effect {
  scenario: Scenario;
  kind: 'primary' | 'secondary';
  service: string;
  metric: string;
  onset: number;
  incident: Incident | null;
}

interface CaseResult {
  scenario: string;
  faultType: string;
  incidentId: string | null;
  hasCause: boolean;
  engineAnswer: string | null;
  engineTop1: boolean;
  outcome: CopilotOutcome | 'not_detected';
  aiSuspect: string | null;
  confidence: string | null;
  aiTop1: boolean;
  agrees: boolean | null;
  citations: number;
  invalidCitations: number;
}

interface Count {
  n: number;
  k: number;
}

export interface SeedAiResult {
  seed: number;
  /** UTC date of the run. */
  date: string;
  provider: 'mock' | 'openai';
  /** Host of LLM_BASE_URL for real-model runs. */
  gateway?: string;
  models: string[];
  /** Shown next to the date in the docs row, e.g. when the result is stale. */
  note?: string;
  toleranceMin: number;
  primaryCases: number;
  engineTop1: Count;
  aiTop1: Count;
  agreement: Count;
  citations: { total: number; invalid: number };
  outcomes: Record<CopilotOutcome, number>;
  noCause: { scenario: string; incidentId: string | null; outcome: string; suspectId: string | null; confidence: string | null; hedged: boolean }[];
  cases: CaseResult[];
}

const pct = (c: Count) => (c.n === 0 ? 'n/a' : `${((100 * c.k) / c.n).toFixed(1)}% (${c.k}/${c.n})`);
const rate = (k: number, n: number) => (n === 0 ? 'n/a' : `${((100 * k) / n).toFixed(1)}% (${k}/${n})`);

async function loadIncidents(pool: Pool, gt: GroundTruth): Promise<Incident[]> {
  const inc = await pool.query<{ id: string; service: string; metric: string; opened_at: Date }>(
    `SELECT i.id, s.name AS service, a.metric, i.opened_at
       FROM incidents i
       JOIN anomalies a ON a.incident_id = i.id AND a.dedupe_key = i.dedupe_key
       JOIN services s ON s.id = i.service_id
      WHERE i.opened_at >= $1 AND i.opened_at <= $2
      ORDER BY i.opened_at, i.id`,
    [gt.start, gt.end],
  );
  const sus = await pool.query<{ incident_id: string; event_id: string; delivery_id: string; score: number; threshold: number | null }>(
    `SELECT s.incident_id, s.event_id, e.delivery_id, s.score, (s.breakdown->>'threshold')::float8 AS threshold
       FROM suspects s JOIN events e ON e.id = s.event_id
      WHERE s.incident_id = ANY($1::bigint[])
      ORDER BY s.incident_id, (s.breakdown->>'rank')::int`,
    [inc.rows.map((r) => r.id)],
  );
  const by = new Map<string, typeof sus.rows>();
  for (const r of sus.rows) by.set(String(r.incident_id), [...(by.get(String(r.incident_id)) ?? []), r]);
  return inc.rows.map((r) => {
    const rows = by.get(String(r.id)) ?? [];
    return {
      id: String(r.id),
      service: r.service,
      metric: r.metric,
      onset: r.opened_at.getTime(),
      suspects: rows.map((x) => ({ eventId: String(x.event_id), deliveryId: x.delivery_id, score: x.score })),
      threshold: rows[0]?.threshold ?? null,
      matched: false,
    };
  });
}

/** Same one-to-one, nearest-first matching as eval/correlation/evaluate.ts. */
function matchPrimary(gt: GroundTruth, incidents: Incident[], tol: number): Effect[] {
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
    i.matched = true;
    e.incident = i;
  }
  return effects.filter((e) => e.kind === 'primary');
}

async function main(): Promise<void> {
  // --report-only: rebuild the docs section from saved results, no model calls.
  if (process.argv.includes('--report-only')) {
    writeSection('ai-evaluation', section());
    return;
  }
  const toleranceMin = Number(arg('--tolerance-min') ?? '5');
  if (!Number.isFinite(toleranceMin) || toleranceMin < 0) throw new Error('--tolerance-min must be a non-negative number');
  const gt = JSON.parse(fs.readFileSync(GROUND_TRUTH, 'utf8')) as GroundTruth;
  const llm = loadLlmConfig(process.env);
  const inner = createProvider(llm);
  // A 429 that survives the provider's own backoff means the gateway quota is spent: stop, write nothing.
  let rateLimited = false;
  const provider: LlmProvider = {
    kind: inner.kind,
    model: inner.model,
    complete: async (req) => {
      try {
        return await inner.complete(req);
      } catch (err) {
        if (err instanceof LlmError && err.code === 'rate_limited') rateLimited = true;
        throw err;
      }
    },
  };
  const expected = arg('--expect-provider');
  if (expected !== undefined && expected !== provider.kind) {
    throw new Error(`--expect-provider ${expected}, but the environment resolves to ${provider.kind}`);
  }
  // Copilot logs outcomes only; keep warnings and errors, drop per-call info lines.
  const logger = new Logger((level, line) => {
    if (level !== 'info') process.stderr.write(`${line}\n`);
  });
  const pool = new Pool({ connectionString: requireDatabaseUrl() });
  const cases: CaseResult[] = [];
  const outcomes: Record<CopilotOutcome, number> = { validated: 0, unverified: 0, invalid_json: 0, invalid_schema: 0, provider_error: 0, not_found: 0 };
  const models = new Set<string>();
  try {
    const primary = matchPrimary(gt, await loadIncidents(pool, gt), toleranceMin * 60_000);
    const copilot = new IncidentCopilot({ store: new PgCopilotStore(pool), provider, logger });
    for (const e of primary) {
      const s = e.scenario;
      const causal = s.causal_deployment?.delivery_id ?? null;
      const inc = e.incident;
      const base = { scenario: s.scenario_id, faultType: s.fault_type, hasCause: causal !== null };
      if (!inc) {
        cases.push({ ...base, incidentId: null, engineAnswer: null, engineTop1: false, outcome: 'not_detected', aiSuspect: null, confidence: null, aiTop1: false, agrees: null, citations: 0, invalidCitations: 0 });
        continue;
      }
      const top = inc.suspects[0];
      const engine = top && top.score >= (inc.threshold ?? 0) ? top : null;
      const engineTop1 = causal === null ? engine === null : engine?.deliveryId === causal;
      // Sequential on purpose: one call at a time.
      const r = await copilot.summarize(inc.id);
      if (rateLimited) {
        throw new Error(`rate limited after backoff at ${s.scenario_id} (${cases.length} cases done); no result written`);
      }
      models.add(r.model);
      outcomes[r.outcome]++;
      const stored = r.summary !== null;
      const aiSuspect = r.summary?.likely_cause.suspect_id ?? null;
      const aiEventId = eventIdFromCitation(aiSuspect);
      const aiDelivery = inc.suspects.find((x) => x.eventId === aiEventId)?.deliveryId ?? null;
      const validated = r.outcome === 'validated';
      const aiTop1 = validated && (causal === null ? aiSuspect === null : aiDelivery === causal);
      cases.push({
        ...base,
        incidentId: inc.id,
        engineAnswer: engine ? `evt_${engine.eventId}` : null,
        engineTop1,
        outcome: r.outcome,
        aiSuspect,
        confidence: r.summary?.confidence ?? null,
        aiTop1,
        agrees: stored ? aiSuspect === (engine ? `evt_${engine.eventId}` : null) : null,
        citations: r.citations?.total ?? 0,
        invalidCitations: r.citations?.invalid ?? 0,
      });
    }
  } finally {
    await pool.end();
  }

  const withCause = cases.filter((c) => c.hasCause);
  const count = (xs: CaseResult[], f: (c: CaseResult) => boolean): Count => ({ n: xs.length, k: xs.filter(f).length });
  const storedCases = cases.filter((c) => c.agrees !== null);
  const result: SeedAiResult = {
    seed: gt.seed,
    date: new Date().toISOString().slice(0, 10),
    provider: provider.kind,
    ...(llm.provider === 'openai' ? { gateway: new URL(llm.baseUrl).host } : {}),
    models: [...models].sort(),
    toleranceMin,
    primaryCases: cases.length,
    engineTop1: count(withCause, (c) => c.engineTop1),
    aiTop1: count(withCause, (c) => c.aiTop1),
    agreement: count(storedCases, (c) => c.agrees === true),
    citations: { total: cases.reduce((n, c) => n + c.citations, 0), invalid: cases.reduce((n, c) => n + c.invalidCitations, 0) },
    outcomes,
    noCause: cases
      .filter((c) => !c.hasCause)
      .map((c) => ({
        scenario: c.scenario,
        incidentId: c.incidentId,
        outcome: c.outcome,
        suspectId: c.aiSuspect,
        confidence: c.confidence,
        hedged: (c.outcome === 'validated' || c.outcome === 'unverified') && (c.aiSuspect === null || c.confidence === 'low'),
      })),
    cases,
  };

  const yn = (b: boolean | null) => (b === null ? '-' : b ? 'yes' : 'no');
  console.log(`AI evaluation, seed ${result.seed}, provider ${result.provider}, model ${result.models.join(', ') || '-'}`);
  if (result.provider === 'mock') console.log('PIPELINE CHECK (mock provider): these numbers are not AI accuracy.');
  console.log('| Scenario | Fault type | Incident | Engine answer | Engine Top-1 | Outcome | AI suspect | Confidence | AI Top-1 | Agrees | Invalid cites |');
  console.log('|---|---|---:|---|---|---|---|---|---|---|---:|');
  for (const c of cases) {
    console.log(
      `| ${c.scenario} | ${c.faultType} | ${c.incidentId ?? '-'} | ${c.engineAnswer ?? 'none'} | ${yn(c.engineTop1)} | ${c.outcome} | ${c.aiSuspect ?? 'null'} | ${c.confidence ?? '-'} | ${yn(c.aiTop1)} | ${yn(c.agrees)} | ${c.invalidCitations}/${c.citations} |`,
    );
  }
  console.log(
    `\nEngine Top-1 ${pct(result.engineTop1)} | AI Top-1 ${pct(result.aiTop1)} | Agreement ${pct(result.agreement)} | ` +
      `Invalid citations ${rate(result.citations.invalid, result.citations.total)} | Unverified ${result.outcomes.unverified} | ` +
      `Failures: invalid_json ${result.outcomes.invalid_json}, invalid_schema ${result.outcomes.invalid_schema}, provider_error ${result.outcomes.provider_error}`,
  );
  for (const n of result.noCause) {
    console.log(`No-cause ${n.scenario}: incident ${n.incidentId ?? '-'}, outcome ${n.outcome}, suspect ${n.suspectId ?? 'null'}, confidence ${n.confidence ?? '-'}, null or low: ${n.hedged ? 'yes' : 'no'}`);
  }

  if (process.argv.includes('--no-write')) return;
  if (result.provider !== 'mock' && outcomes.validated + outcomes.unverified === 0) {
    throw new Error('no usable responses from the real provider; no result written');
  }
  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  fs.writeFileSync(path.join(RESULTS_DIR, resultFile(result)), `${JSON.stringify(result, null, 2)}\n`);
  writeSection('ai-evaluation', section());
}

/** seed-N-mock.json, or seed-N-openai-<model slug>.json so runs of different models are kept. */
function resultFile(r: SeedAiResult): string {
  if (r.provider === 'mock') return `seed-${r.seed}-mock.json`;
  const slug = (r.models.join('+') || 'unknown').toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^-+|-+$/g, '');
  return `seed-${r.seed}-openai-${slug}.json`;
}

/** One line per real model: gateway, seeds run, and whether it is a single seed. */
function realModelNotes(results: readonly SeedAiResult[]): string {
  const by = new Map<string, SeedAiResult[]>();
  for (const r of results.filter((x) => x.provider !== 'mock')) {
    const k = `${r.models.join(', ') || 'unknown'} via ${r.gateway ?? r.provider}`;
    by.set(k, [...(by.get(k) ?? []), r]);
  }
  return [...by.entries()]
    .map(([k, rs]) => {
      const seeds = rs.map((r) => r.seed).sort((a, b) => a - b);
      const ok = rs.some((r) => r.outcomes.validated + r.outcomes.unverified > 0);
      const scope =
        seeds.length === 1
          ? `**single seed (${seeds[0]}) only**; held-out seeds not run, so these numbers are not yet checked on other data`
          : `seeds ${seeds.join(', ')}`;
      return `- \`${k}\`: ${scope}.${ok ? '' : ' No usable responses (see failure columns); not a measure of model accuracy.'}`;
    })
    .join('\n');
}

function section(): string {
  const results = fs
    .readdirSync(RESULTS_DIR)
    .filter((f) => /^seed-\d+-(mock|openai-[a-z0-9._-]+)\.json$/.test(f))
    .map((f) => JSON.parse(fs.readFileSync(path.join(RESULTS_DIR, f), 'utf8')) as SeedAiResult)
    .sort(
      (a, b) =>
        (a.provider === b.provider ? 0 : a.provider === 'mock' ? -1 : 1) ||
        a.models.join().localeCompare(b.models.join()) ||
        (a.seed === 42 ? -1 : b.seed === 42 ? 1 : a.seed - b.seed),
    );
  const allMock = results.every((r) => r.provider === 'mock');
  const rows = results.map((r) => {
    const o = r.outcomes;
    const nc = r.noCause.map((n) => (n.hedged ? 'yes' : 'no')).join(', ') || '-';
    const label = r.provider === 'mock' ? 'mock (pipeline check)' : r.gateway ?? r.provider;
    return `| ${r.seed} | ${r.date}${r.note ? ` (**${r.note}**)` : ''} | ${label} | ${r.models.join(', ') || '-'} | ${pct(r.engineTop1)} | ${pct(r.aiTop1)} | ${pct(r.agreement)} | ${rate(r.citations.invalid, r.citations.total)} | ${o.unverified} | ${o.invalid_schema} | ${o.invalid_json} | ${o.provider_error} | ${nc} |`;
  });
  return `## AI copilot evaluation${allMock ? ': pipeline check (mock provider)' : ''}

Produced by \`eval/ai/evaluate.ts\`. Raw numbers and per-case results: \`eval/ai/results/seed-N-mock.json\` and \`seed-N-openai-<model>.json\`.
${
  allMock
    ? `
**These rows use the mock provider. They check the pipeline (evidence, prompt, parsing,
schema and citation validation, storage), not AI accuracy.** The mock restates the
engine's answer, so AI Top-1 equals engine Top-1 and agreement is 100% by construction.
Run with \`LLM_API_KEY\` set to measure a real model.
`
    : `
Rows labeled "mock (pipeline check)" use the mock provider and are not AI accuracy.

Real-model runs:
${realModelNotes(results)}
`
}
- Cases: the primary incident of each scenario, matched as in the correlation evaluation
  (service, metric, onset within 5 min). One copilot call per incident, sequentially.
- Engine Top-1: the engine answers "deployment" and ranks the causal deployment first
  (scenarios with a causal deployment).
- AI Top-1: a **validated** summary whose \`likely_cause.suspect_id\` is the causal deployment.
  Unparseable, schema-invalid, failed and unverified responses count as wrong.
- Agreement: \`likely_cause.suspect_id\` equals the engine's answer (top suspect at or above
  the threshold, else null), over stored summaries.
- Invalid citation rate: cited ids (and non-null suspect ids) not in the evidence allow-list.
- Unverified: summaries stored with \`validated = false\`.
- Schema-invalid, invalid JSON, provider errors: responses that failed (nothing stored).
  The schema is strict: exact keys at every level, no extra fields.
- No-cause: for the scenario with no causal deployment, whether the AI answered
  \`suspect_id: null\` or low confidence.
- Model: the name the gateway reported in its responses.

| Seed | Date | Provider / gateway | Model | Engine Top-1 | AI Top-1 | Agreement | Invalid citations | Unverified | Schema-invalid | Invalid JSON | Provider errors | No-cause: null or low |
|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|
${rows.join('\n')}

Caveat: synthetic data from the same simulator as the correlation evaluation.`;
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : 'evaluation failed');
  process.exit(1);
});
