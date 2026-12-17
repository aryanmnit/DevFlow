import type { Queryable } from '../repositories';
import type { RawIncident } from './evidence';
import { TOP_SUSPECTS } from './evidence';
import type { IncidentSummary } from './schema';

export interface CopilotStore {
  /** Null when the incident does not exist. */
  loadIncident(incidentId: string): Promise<RawIncident | null>;
  /** Returns the new summaries.id. */
  insertSummary(incidentId: string, summary: IncidentSummary, validated: boolean, model: string): Promise<string>;
}

const rec = (v: unknown): Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

export class PgCopilotStore implements CopilotStore {
  constructor(private readonly db: Queryable) {}

  async loadIncident(incidentId: string): Promise<RawIncident | null> {
    const inc = await this.db.query<{
      opened_at: Date;
      repo_id: string;
      service: string;
      anomaly_id: string | null;
      metric: string | null;
      score: number | null;
      onset_at: Date | null;
      evidence: unknown;
    }>(
      `SELECT i.opened_at, s.repo_id, s.name AS service,
              a.id AS anomaly_id, a.metric, a.score, a.onset_at, a.evidence
         FROM incidents i
         JOIN services s ON s.id = i.service_id
         LEFT JOIN anomalies a ON a.incident_id = i.id AND a.dedupe_key = i.dedupe_key
        WHERE i.id = $1`,
      [incidentId],
    );
    const row = inc.rows[0];
    if (!row) return null;
    const repoId = String(row.repo_id);
    const sus = await this.db.query<{ event_id: string; score: number; breakdown: unknown }>(
      `SELECT event_id, score, breakdown FROM suspects
        WHERE incident_id = $1
        ORDER BY (breakdown->>'rank')::int NULLS LAST, score DESC, id`,
      [incidentId],
    );
    const svc = await this.db.query<{ id: string; name: string }>('SELECT id, name FROM services WHERE repo_id = $1', [repoId]);
    const suspects = sus.rows.map((r) => ({ eventId: String(r.event_id), score: r.score, breakdown: rec(r.breakdown) }));
    const pullRequests: RawIncident['pullRequests'] = new Map();
    for (const s of suspects.slice(0, TOP_SUSPECTS)) {
      const sha = rec(s.breakdown.change).sha;
      if (typeof sha !== 'string') continue;
      // Latest event first: the merged ("closed") payload carries the final files list.
      const pr = await this.db.query<{ id: string; pr: unknown }>(
        `SELECT id, payload->'pull_request' AS pr FROM events
          WHERE repo_id = $1 AND type = 'pull_request'
            AND (payload->'pull_request'->>'merge_commit_sha' = $2 OR payload->'pull_request'->'head'->>'sha' = $2)
          ORDER BY occurred_at DESC, id DESC
          LIMIT 1`,
        [repoId, sha],
      );
      if (pr.rows[0]) pullRequests.set(s.eventId, { eventId: String(pr.rows[0].id), pullRequest: rec(pr.rows[0].pr) });
    }
    return {
      incidentId,
      service: row.service,
      metric: row.metric ?? 'unknown',
      openedAt: row.opened_at,
      anomaly:
        row.anomaly_id !== null && row.onset_at !== null
          ? { id: String(row.anomaly_id), score: row.score ?? 0, onsetAt: row.onset_at, evidence: rec(row.evidence) }
          : null,
      suspects,
      pullRequests,
      services: new Map(svc.rows.map((r) => [String(r.id), r.name])),
      logs: [],
    };
  }

  async insertSummary(incidentId: string, summary: IncidentSummary, validated: boolean, model: string): Promise<string> {
    const { rows } = await this.db.query<{ id: string }>(
      'INSERT INTO summaries (incident_id, json, validated, model) VALUES ($1, $2, $3, $4) RETURNING id',
      [incidentId, JSON.stringify(summary), validated, model],
    );
    return String(rows[0]!.id);
  }
}
