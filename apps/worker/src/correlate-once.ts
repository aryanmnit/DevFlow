/**
 * Correlates every incident (optionally only those opened in [--from, --to])
 * in onset order, so the historical signal only sees earlier incidents.
 * --replace recomputes incidents that already have suspects; without it they
 * are skipped.
 *
 *   node dist/correlate-once.js [--from ISO] [--to ISO] [--replace]
 */
import { Pool } from 'pg';
import { ConfigError, requireNonEmpty } from './config';
import { loadCorrelationConfig } from './correlation/config';
import { correlateIncident } from './correlation/engine';
import { PgCorrelationStore } from './correlation/store';
import { Logger } from './logger';

class UsageError extends Error {}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function parseDate(name: string, raw: string | undefined): Date | null {
  if (raw === undefined) return null;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) throw new UsageError(`${name} must be an ISO timestamp`);
  return d;
}

async function main(): Promise<void> {
  const logger = new Logger();
  const databaseUrl = requireNonEmpty(process.env, 'DATABASE_URL');
  const cfg = loadCorrelationConfig(process.env);
  const from = parseDate('--from', arg('--from'));
  const to = parseDate('--to', arg('--to'));
  const replace = process.argv.includes('--replace');
  const pool = new Pool({ connectionString: databaseUrl });
  try {
    // The anomaly with the incident's own dedupe_key is the one that opened it.
    const { rows } = await pool.query<{ id: string; service_id: string; metric: string; opened_at: Date }>(
      `SELECT i.id, i.service_id, a.metric, i.opened_at
         FROM incidents i JOIN anomalies a ON a.incident_id = i.id AND a.dedupe_key = i.dedupe_key
        WHERE ($1::timestamptz IS NULL OR i.opened_at >= $1) AND ($2::timestamptz IS NULL OR i.opened_at <= $2)
        ORDER BY i.opened_at, i.id`,
      [from, to],
    );
    const store = new PgCorrelationStore(pool);
    const counts = { incidents: rows.length, written: 0, skipped: 0, deployment: 0, noDeployment: 0 };
    const started = process.hrtime.bigint();
    for (const r of rows) {
      const res = await correlateIncident(
        store,
        cfg,
        { id: String(r.id), serviceId: String(r.service_id), metric: r.metric, onsetAt: r.opened_at.getTime() },
        replace,
      );
      if (res.written) counts.written++;
      else counts.skipped++;
      if (res.answer === 'deployment') counts.deployment++;
      else counts.noDeployment++;
    }
    const seconds = Number(process.hrtime.bigint() - started) / 1e9;
    logger.info('correlation complete', { ...counts, replace, seconds: Number(seconds.toFixed(2)) });
  } finally {
    await pool.end();
  }
}

main().catch((err: unknown) => {
  if (err instanceof ConfigError || err instanceof UsageError) process.stderr.write(`${err.message}\n`);
  else new Logger().error('correlation failed', { error: err instanceof Error ? err.name : typeof err });
  process.exit(1);
});
