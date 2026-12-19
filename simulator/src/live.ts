/**
 * Runs one simulated scenario against a running stack, in real time.
 *
 *   node dist/live.js [--seed N] [--lead-seconds 120]
 *
 * Picks a seed whose first scenario produces an incident, shifts the dataset
 * so the fault starts about --lead-seconds from now, then loads the 2-hour
 * warm-up (already in the past) and sends the scenario's webhook events, then
 * keeps running and inserts each later metric point once its timestamp has
 * passed, so the fault "happens" on schedule and no future points are stored.
 *
 * Reads only the observable files (metrics, events, incidents); never the
 * evaluation labels. Needs DATABASE_URL and GITHUB_WEBHOOK_SECRET.
 */
import * as fs from 'fs';
import * as path from 'path';
import type { Pool } from 'pg';
import { DATA_DIR, loadServices } from './config';
import { createPool } from './db';
import { generate } from './generator';
import type { SimEvent } from './github-events';
import { loadMetrics } from './load';
import { sendAll } from './send';

const TICK_MS = 15_000;
const WARMUP_MS = 2 * 60 * 60_000;
const MAX_SEED_TRIES = 200;
const PROBE_START = '2025-01-06T00:00:00Z';

interface IncidentReport {
  service: string;
  metric: string;
  reported_at: string;
  window: { from: string; to: string };
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/** The first scenario's incident report, if the first scenario produces one. */
function firstIncident(files: ReturnType<typeof generate>, start: string): IncidentReport | null {
  const incidents = JSON.parse(files['incidents.json']) as IncidentReport[];
  const first = incidents[0];
  return first && Date.parse(first.window.from) === Date.parse(start) + WARMUP_MS ? first : null;
}

export interface LivePlan {
  seed: number;
  start: string;
  incident: IncidentReport;
  metricsCsv: string;
  events: SimEvent[];
}

/** Pure: builds the shifted dataset for `now`. Exported for tests. */
export function planLive(now: number, leadMs: number, seedFrom: number): LivePlan {
  const services = loadServices();
  for (let seed = seedFrom; seed < seedFrom + MAX_SEED_TRIES; seed++) {
    const probe = firstIncident(generate(services, { seed, start: PROBE_START }), PROBE_START);
    if (!probe) continue;
    // reported_at is 4 ticks after the onset tick.
    const onsetOffset = Date.parse(probe.reported_at) - 4 * TICK_MS - Date.parse(PROBE_START);
    const startMs = Math.floor((now + leadMs - onsetOffset) / TICK_MS) * TICK_MS;
    const start = new Date(startMs).toISOString();
    const files = generate(services, { seed, start });
    const incident = firstIncident(files, start);
    if (!incident) continue;
    const end = incident.window.to;
    const lines = files['metrics.csv'].split('\n');
    const kept = [lines[0], ...lines.slice(1).filter((l) => l.length > 0 && l.slice(0, l.indexOf(',')) <= end)];
    const events = (JSON.parse(files['events.json']) as SimEvent[]).filter((e) => e.occurred_at <= end);
    return { seed, start, incident, metricsCsv: kept.join('\n') + '\n', events };
  }
  throw new Error('no seed with an incident in the first scenario');
}

async function main(): Promise<void> {
  const secret = process.env.GITHUB_WEBHOOK_SECRET;
  if (!secret) throw new Error('GITHUB_WEBHOOK_SECRET is required');
  const lead = Number(arg('--lead-seconds') ?? '120');
  if (!Number.isFinite(lead) || lead < 0 || lead > 3600) throw new Error('--lead-seconds must be 0-3600');
  const seedArg = arg('--seed');
  const seedFrom = seedArg === undefined ? 1000 + (Math.floor(Date.now() / 1000) % 1_000_000) : Number(seedArg);
  if (!Number.isSafeInteger(seedFrom) || seedFrom < 0) throw new Error('--seed must be a non-negative integer');

  const plan = planLive(Date.now(), lead * 1000, seedFrom);
  const dir = path.join(DATA_DIR, 'live');
  fs.mkdirSync(dir, { recursive: true });
  const metricsFile = path.join(dir, 'metrics.csv');
  fs.writeFileSync(metricsFile, plan.metricsCsv, 'utf8');
  fs.writeFileSync(path.join(dir, 'events.json'), JSON.stringify(plan.events, null, 2) + '\n', 'utf8');

  const repoId = loadServices().repository.github_id;
  const [header, ...rows] = plan.metricsCsv.split('\n').filter((l) => l.length > 0);
  const loadRows = async (pool: Pool, chunk: string[]): Promise<number> => {
    fs.writeFileSync(metricsFile, [header, ...chunk].join('\n') + '\n', 'utf8');
    return loadMetrics(pool, metricsFile, repoId);
  };

  const pool = createPool();
  try {
    // Only points already in the past are loaded now; the rest are inserted
    // as their timestamps pass, so the dashboard never shows future points.
    const first = splitDue(rows, new Date().toISOString());
    let pending = first.later;
    console.log(`seed=${plan.seed} start=${plan.start}: loaded ${await loadRows(pool, first.due)} metric rows`);

    const url = process.env.WEBHOOK_URL ?? `http://localhost:${process.env.PORT ?? '3000'}/webhooks/github`;
    const c = await sendAll(plan.events, { url, secret });
    console.log(`sent ${plan.events.length} events: ${c.accepted} accepted, ${c.duplicate} duplicate`);
    console.log(
      `expect an incident on ${plan.incident.service} ${plan.incident.metric} around ${plan.incident.reported_at} ` +
        `(scenario window ${plan.incident.window.from} to ${plan.incident.window.to})`,
    );

    while (pending.length > 0) {
      const wait = Math.max(0, Date.parse(rowTime(pending[0] as string)) - Date.now());
      await new Promise((r) => setTimeout(r, wait));
      const next = splitDue(pending, new Date().toISOString());
      pending = next.later;
      if (next.due.length > 0) await loadRows(pool, next.due);
    }
    console.log('all scenario metrics loaded');
  } finally {
    await pool.end();
  }
}

function rowTime(line: string): string {
  return line.slice(0, line.indexOf(','));
}

/** Pure: splits time-sorted CSV rows into those at or before `nowIso` and the rest. Exported for tests. */
export function splitDue(rows: string[], nowIso: string): { due: string[]; later: string[] } {
  const due: string[] = [];
  const later: string[] = [];
  for (const r of rows) (Date.parse(rowTime(r)) <= Date.parse(nowIso) ? due : later).push(r);
  return { due, later };
}

if (require.main === module) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : 'live run failed');
    process.exit(1);
  });
}
