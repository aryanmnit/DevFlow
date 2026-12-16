import type { Anomaly } from '@devflow/detector';
import type { Queryable } from '../repositories';

export const DEDUPE_BUCKET_MS = 10 * 60_000;

/** service_id:metric:onset floored to 10 minutes (ISO, UTC). */
export function dedupeKey(serviceId: string, metric: string, onsetMs: number): string {
  const floored = Math.floor(onsetMs / DEDUPE_BUCKET_MS) * DEDUPE_BUCKET_MS;
  return `${serviceId}:${metric}:${new Date(floored).toISOString()}`;
}

export interface OpenIncident {
  id: string;
  serviceId: string;
  metric: string;
  onsetAt: number;
  baseline: number;
  scale: number;
  threshold: number;
}

export interface SeriesPoint {
  time: number;
  value: number;
}

/**
 * created: a new incident was opened for the anomaly.
 * linked: the anomaly was attached to an open incident for the same service and metric.
 * duplicate: the anomaly (or its incident) was already recorded; nothing was written.
 */
export type RecordOutcome = 'created' | 'linked' | 'duplicate';

export interface RecordResult {
  outcome: RecordOutcome;
  dedupeKey: string;
  incidentId: string | null;
}

export interface IncidentStore {
  listServiceIds(): Promise<string[]>;
  recordAnomaly(anomaly: Anomaly): Promise<RecordResult>;
  /** Open incidents with the baseline of the anomaly that opened them; optionally for one series. */
  listOpenIncidents(series?: { serviceId: string; metric: string }): Promise<OpenIncident[]>;
  readSeries(serviceId: string, metric: string, from: Date, to: Date): Promise<SeriesPoint[]>;
  /** Sets status = 'resolved' and resolved_at; no-op if already resolved. */
  resolve(incidentId: string, resolvedAt: Date): Promise<boolean>;
}

/** Operations recordAnomaly runs inside one transaction. */
export interface IncidentTx {
  /** Serializes recording for one service and metric until the transaction ends. */
  lockSeries(serviceId: string, metric: string): Promise<void>;
  findOpenIncident(serviceId: string, metric: string): Promise<string | null>;
  /** Returns the new incident id, or null when dedupe_key already exists. */
  insertIncident(key: string, serviceId: string, openedAt: Date): Promise<string | null>;
  /** Returns false when the anomaly's dedupe_key already exists. */
  insertAnomaly(anomaly: Anomaly, key: string, incidentId: string): Promise<boolean>;
}

/**
 * Links the anomaly to an open incident for the same service and metric if
 * there is one; otherwise opens an incident keyed by dedupe_key. The
 * incidents.dedupe_key and anomalies.dedupe_key unique constraints make
 * reprocessing the same anomaly a no-op.
 */
export async function recordAnomalyTx(tx: IncidentTx, a: Anomaly): Promise<RecordResult> {
  const key = dedupeKey(a.serviceId, a.metric, a.onsetAt);
  await tx.lockSeries(a.serviceId, a.metric);
  const open = await tx.findOpenIncident(a.serviceId, a.metric);
  if (open !== null) {
    const inserted = await tx.insertAnomaly(a, key, open);
    return { outcome: inserted ? 'linked' : 'duplicate', dedupeKey: key, incidentId: open };
  }
  const id = await tx.insertIncident(key, a.serviceId, new Date(a.onsetAt));
  if (id === null) return { outcome: 'duplicate', dedupeKey: key, incidentId: null };
  await tx.insertAnomaly(a, key, id);
  return { outcome: 'created', dedupeKey: key, incidentId: id };
}

const iso = (ms: number) => new Date(ms).toISOString();

/** The anomalies.evidence document. */
export function evidenceJson(a: Anomaly): Record<string, unknown> {
  return {
    baseline: a.baseline,
    observed: a.observed,
    mad: a.mad,
    scale: a.scale,
    threshold: a.threshold,
    end_at: iso(a.endAt),
    ongoing: a.ongoing,
    window: { from: iso(a.evidence.from), to: iso(a.evidence.to), baseline_from: iso(a.evidence.baselineFrom) },
    points: a.evidence.points.map((p) => ({ t: iso(p.time), v: p.value, s: Number(p.score.toFixed(3)) })),
  };
}

class PgIncidentTx implements IncidentTx {
  constructor(private readonly db: Queryable) {}

  async lockSeries(serviceId: string, metric: string): Promise<void> {
    await this.db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`anomaly:${serviceId}:${metric}`]);
  }

  async findOpenIncident(serviceId: string, metric: string): Promise<string | null> {
    const { rows } = await this.db.query<{ id: string }>(
      `SELECT i.id FROM incidents i
         JOIN anomalies a ON a.incident_id = i.id AND a.dedupe_key = i.dedupe_key
        WHERE i.status = 'open' AND i.service_id = $1 AND a.metric = $2
        ORDER BY i.opened_at DESC
        LIMIT 1`,
      [serviceId, metric],
    );
    return rows[0] ? String(rows[0].id) : null;
  }

  async insertIncident(key: string, serviceId: string, openedAt: Date): Promise<string | null> {
    const { rows } = await this.db.query<{ id: string }>(
      `INSERT INTO incidents (dedupe_key, service_id, status, opened_at)
       VALUES ($1, $2, 'open', $3)
       ON CONFLICT (dedupe_key) DO NOTHING
       RETURNING id`,
      [key, serviceId, openedAt],
    );
    return rows[0] ? String(rows[0].id) : null;
  }

  async insertAnomaly(a: Anomaly, key: string, incidentId: string): Promise<boolean> {
    const { rows } = await this.db.query(
      `INSERT INTO anomalies (service_id, metric, score, onset_at, evidence, dedupe_key, incident_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (dedupe_key) DO NOTHING
       RETURNING id`,
      [a.serviceId, a.metric, a.score, new Date(a.onsetAt), JSON.stringify(evidenceJson(a)), key, incidentId],
    );
    return rows.length > 0;
  }
}

/** The subset of `pg.Pool` the store uses. */
export interface TransactionalDb extends Queryable {
  connect(): Promise<Queryable & { release(err?: Error | boolean): void }>;
}

interface OpenRow extends Record<string, unknown> {
  id: string;
  service_id: string;
  metric: string;
  onset_at: Date;
  evidence: { baseline?: unknown; scale?: unknown; threshold?: unknown };
}

export class PgIncidentStore implements IncidentStore {
  constructor(private readonly db: TransactionalDb) {}

  async listServiceIds(): Promise<string[]> {
    const { rows } = await this.db.query<{ id: string }>('SELECT id FROM services ORDER BY id');
    return rows.map((r) => String(r.id));
  }

  async recordAnomaly(a: Anomaly): Promise<RecordResult> {
    const client = await this.db.connect();
    let failed = false;
    try {
      await client.query('BEGIN');
      const result = await recordAnomalyTx(new PgIncidentTx(client), a);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      failed = true;
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release(failed);
    }
  }

  async listOpenIncidents(series?: { serviceId: string; metric: string }): Promise<OpenIncident[]> {
    // The anomaly with the incident's own dedupe_key is the one that opened it.
    const { rows } = await this.db.query<OpenRow>(
      `SELECT i.id, i.service_id, a.metric, a.onset_at, a.evidence
         FROM incidents i JOIN anomalies a ON a.incident_id = i.id AND a.dedupe_key = i.dedupe_key
        WHERE i.status = 'open'
          AND ($1::bigint IS NULL OR i.service_id = $1)
          AND ($2::text IS NULL OR a.metric = $2)
        ORDER BY i.id`,
      [series?.serviceId ?? null, series?.metric ?? null],
    );
    const out: OpenIncident[] = [];
    for (const r of rows) {
      const { baseline, scale, threshold } = r.evidence ?? {};
      if (typeof baseline !== 'number' || typeof scale !== 'number' || typeof threshold !== 'number') continue;
      out.push({
        id: String(r.id),
        serviceId: String(r.service_id),
        metric: r.metric,
        onsetAt: r.onset_at.getTime(),
        baseline,
        scale,
        threshold,
      });
    }
    return out;
  }

  async readSeries(serviceId: string, metric: string, from: Date, to: Date): Promise<SeriesPoint[]> {
    const { rows } = await this.db.query<{ t: number; value: number }>(
      `SELECT (extract(epoch FROM time) * 1000)::float8 AS t, value
         FROM metrics
        WHERE service_id = $1 AND name = $2 AND time >= $3 AND time <= $4
        ORDER BY time`,
      [serviceId, metric, from, to],
    );
    return rows.map((r) => ({ time: r.t, value: r.value }));
  }

  async resolve(incidentId: string, resolvedAt: Date): Promise<boolean> {
    const { rows } = await this.db.query(
      `UPDATE incidents SET status = 'resolved', resolved_at = $2
        WHERE id = $1 AND status = 'open'
        RETURNING id`,
      [incidentId, resolvedAt],
    );
    return rows.length > 0;
  }
}
