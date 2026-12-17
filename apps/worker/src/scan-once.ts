/**
 * One-shot detection over the whole metrics time range (or --from/--to),
 * for evaluation. Records incidents exactly as the scheduler does, then
 * auto-resolves them as of the end of the range. Each new incident is
 * correlated as it is created (see correlate-once.js to recompute in onset order)
 * and, unless --no-copilot is given, summarized by the AI copilot.
 *
 *   node dist/scan-once.js [--from ISO] [--to ISO] [--no-copilot]
 */
import { DetectorClient } from '@devflow/detector';
import { Pool } from 'pg';
import { ConfigError } from './config';
import { loadCorrelationConfig } from './correlation/config';
import { correlateIncident, type IncidentRef } from './correlation/engine';
import { PgCorrelationStore } from './correlation/store';
import { loadDetectionConfig } from './detection/config';
import { PgIncidentStore } from './detection/incident-store';
import { scanRange } from './detection/scanner';
import { createProvider, IncidentCopilot, loadLlmConfig, PgCopilotStore } from './llm';
import { Logger } from './logger';

/** Errors whose message is safe to print (no connection details). */
class UsageError extends Error {}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function parseDate(name: string, raw: string): Date {
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) throw new UsageError(`${name} must be an ISO timestamp`);
  return d;
}

async function main(): Promise<void> {
  const logger = new Logger();
  const config = loadDetectionConfig(process.env);
  const correlation = loadCorrelationConfig(process.env);
  const llm = loadLlmConfig(process.env);
  const pool = new Pool({ connectionString: config.databaseUrl });
  const detector = new DetectorClient(config.detectorUrl, config.detectorTimeoutMs);
  try {
    const { rows } = await pool.query<{ min: Date | null; max: Date | null }>('SELECT min(time), max(time) FROM metrics');
    const fromArg = arg('--from');
    const toArg = arg('--to');
    const from = fromArg ? parseDate('--from', fromArg) : rows[0]?.min;
    const to = toArg ? parseDate('--to', toArg) : rows[0]?.max;
    if (!from || !to) throw new UsageError('metrics table is empty; load the simulator data first');
    const started = process.hrtime.bigint();
    const correlationStore = new PgCorrelationStore(pool);
    const correlator = { correlate: (i: IncidentRef) => correlateIncident(correlationStore, correlation, i) };
    // --no-copilot: the AI evaluation makes its own single call per incident.
    const copilot = process.argv.includes('--no-copilot')
      ? undefined
      : new IncidentCopilot({ store: new PgCopilotStore(pool), provider: createProvider(llm), logger });
    const r = await scanRange({ detector, store: new PgIncidentStore(pool), logger, correlator, copilot }, from, to, config.resolveQuietMs);
    const seconds = Number(process.hrtime.bigint() - started) / 1e9;
    logger.info('one-shot scan complete', {
      from: from.toISOString(),
      to: to.toISOString(),
      ...r,
      seconds: Number(seconds.toFixed(2)),
    });
    if (r.failedSeries > 0 || r.correlationFailures > 0) process.exitCode = 1;
  } finally {
    detector.close();
    await pool.end();
  }
}

main().catch((err: unknown) => {
  if (err instanceof ConfigError || err instanceof UsageError) process.stderr.write(`${err.message}\n`);
  else new Logger().error('one-shot scan failed', { error: err instanceof Error ? err.name : typeof err });
  process.exit(1);
});
