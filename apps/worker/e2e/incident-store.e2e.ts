/**
 * PgIncidentStore against a real TimescaleDB (Testcontainers; needs Docker).
 * Checks the UNIQUE dedupe_key + ON CONFLICT DO NOTHING path and the open-incident
 * link, which an in-memory fake cannot prove. Runs under `pnpm test:e2e` only.
 */
import * as fs from 'fs';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { Anomaly } from '@devflow/detector';
import { Pool } from 'pg';
import { PgIncidentStore } from '../src/detection/incident-store';
import { resolveOpenIncidents } from '../src/detection/resolver';
import { MIGRATIONS, POSTGRES_IMAGE } from './harness';

jest.setTimeout(180_000);

const STEP = 15_000;
const ONSET = Date.UTC(2025, 0, 6, 3, 15);

function anomaly(serviceId: string, onsetAt = ONSET): Anomaly {
  return {
    score: 18.4,
    serviceId,
    metric: 'error_rate',
    onsetAt,
    endAt: onsetAt + 60 * STEP,
    baseline: 0.004,
    observed: 0.065,
    mad: 0.0012,
    scale: 0.0018,
    threshold: 6,
    ongoing: false,
    evidence: {
      from: onsetAt,
      to: onsetAt + 60 * STEP,
      baselineFrom: onsetAt - 3_600_000,
      points: [{ time: onsetAt, value: 0.05, score: 12 }],
    },
  };
}

describe('PgIncidentStore', () => {
  let container: StartedPostgreSqlContainer;
  let pool: Pool;
  let store: PgIncidentStore;
  let serviceId: string;

  beforeAll(async () => {
    container = await new PostgreSqlContainer(POSTGRES_IMAGE).start();
    pool = new Pool({ connectionString: container.getConnectionUri() });
    for (const file of MIGRATIONS) await pool.query(fs.readFileSync(file, 'utf8'));
    const repo = await pool.query<{ id: string }>(`INSERT INTO repositories (github_id, name) VALUES (1, 'r') RETURNING id`);
    const svc = await pool.query<{ id: string }>(`INSERT INTO services (repo_id, name) VALUES ($1, 'payment') RETURNING id`, [
      repo.rows[0]!.id,
    ]);
    serviceId = String(svc.rows[0]!.id);
    store = new PgIncidentStore(pool);
  });

  afterAll(async () => {
    await pool?.end();
    await container?.stop();
  });

  async function counts(): Promise<{ incidents: number; anomalies: number }> {
    const { rows } = await pool.query<{ i: number; a: number }>(
      'SELECT (SELECT count(*) FROM incidents)::int AS i, (SELECT count(*) FROM anomalies)::int AS a',
    );
    return { incidents: rows[0]!.i, anomalies: rows[0]!.a };
  }

  it('the same anomaly processed twice gives exactly one incident', async () => {
    const first = await store.recordAnomaly(anomaly(serviceId));
    const second = await store.recordAnomaly(anomaly(serviceId));
    expect(first).toMatchObject({ outcome: 'created', dedupeKey: `${serviceId}:error_rate:2025-01-06T03:10:00.000Z` });
    expect(second.outcome).toBe('duplicate');
    // Concurrent duplicates, and an onset in the same 10-minute bucket.
    await Promise.all([1, 2, 3, 4].map(() => store.recordAnomaly(anomaly(serviceId, ONSET + 4 * 60_000))));
    expect(await counts()).toEqual({ incidents: 1, anomalies: 1 });

    const { rows } = await pool.query(
      `SELECT i.status, i.opened_at, a.incident_id = i.id AS linked, a.evidence->>'baseline' AS baseline
         FROM incidents i JOIN anomalies a ON a.dedupe_key = i.dedupe_key`,
    );
    expect(rows[0]).toMatchObject({ status: 'open', opened_at: new Date(ONSET), linked: true, baseline: '0.004' });
  });

  it('links a later anomaly on the same series to the open incident', async () => {
    const later = await store.recordAnomaly(anomaly(serviceId, ONSET + 25 * 60_000));
    expect(later.outcome).toBe('linked');
    expect(await counts()).toEqual({ incidents: 1, anomalies: 2 });
    const { rows } = await pool.query<{ n: number }>('SELECT count(DISTINCT incident_id)::int AS n FROM anomalies');
    expect(rows[0]!.n).toBe(1);
  });

  it('auto-resolves once the metric stays within baseline for the quiet period', async () => {
    // 10 elevated points, then back to baseline.
    const times: Date[] = [];
    const values: number[] = [];
    for (let i = 0; i < 40; i++) {
      times.push(new Date(ONSET + i * STEP));
      values.push(i < 10 ? 0.06 : 0.004);
    }
    await pool.query(
      `INSERT INTO metrics (time, service_id, name, value)
       SELECT t, $2::bigint, 'error_rate', v FROM unnest($1::timestamptz[], $3::float8[]) AS u(t, v)`,
      [times, serviceId, values],
    );
    // Quiet period not complete yet at point 14.
    expect(await resolveOpenIncidents(store, ONSET + 14 * STEP, 5 * 60_000)).toBe(0);
    expect(await resolveOpenIncidents(store, ONSET + 39 * STEP, 5 * 60_000)).toBe(1);
    const { rows } = await pool.query<{ status: string; resolved_at: Date }>('SELECT status, resolved_at FROM incidents');
    // Quiet from point 10; 300 s later is point 30.
    expect(rows[0]).toEqual({ status: 'resolved', resolved_at: new Date(ONSET + 30 * STEP) });
    expect(await resolveOpenIncidents(store, ONSET + 39 * STEP, 5 * 60_000)).toBe(0);
  });
});
