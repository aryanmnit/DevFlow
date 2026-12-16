import type { TransactionalDb } from '../detection/incident-store';
import type { Queryable } from '../repositories';
import { pullRequestHeadShas, type DeploymentCandidate, type RelatedEvent } from './change';
import type { CorrelationStore, SuspectRow } from './engine';
import type { PriorBlame, ServiceInfo } from './signals';

const toMs = (d: Date | null) => (d ? d.getTime() : 0);

interface EventRow extends Record<string, unknown> {
  type: string;
  occurred_at: Date;
  actor: string | null;
  payload: unknown;
}
const toRelated = (r: EventRow): RelatedEvent => ({ type: r.type, occurredAt: toMs(r.occurred_at), actor: r.actor, payload: r.payload });

export class PgCorrelationStore implements CorrelationStore {
  constructor(private readonly db: TransactionalDb) {}

  async loadServices(serviceId: string): Promise<{ repoId: string; services: ServiceInfo[] } | null> {
    const { rows } = await this.db.query<{ id: string; repo_id: string; name: string; path_patterns: string[]; depends_on: string[] }>(
      `SELECT s.id, s.repo_id, s.name, s.path_patterns, s.depends_on
         FROM services s
        WHERE s.repo_id = (SELECT repo_id FROM services WHERE id = $1)
        ORDER BY s.id`,
      [serviceId],
    );
    if (rows.length === 0) return null;
    return {
      repoId: String(rows[0]!.repo_id),
      services: rows.map((r) => ({
        id: String(r.id),
        name: r.name,
        pathPatterns: r.path_patterns ?? [],
        dependsOn: (r.depends_on ?? []).map(String),
      })),
    };
  }

  async listCandidates(repoId: string, from: Date, to: Date): Promise<DeploymentCandidate[]> {
    const { rows } = await this.db.query<{ id: string; event_id: string; sha: string; started_at: Date; payload: unknown }>(
      `SELECT d.id, d.event_id, d.sha, d.started_at, e.payload
         FROM deployments d JOIN events e ON e.id = d.event_id
        WHERE e.repo_id = $1 AND d.started_at >= $2 AND d.started_at <= $3
        ORDER BY d.started_at DESC, d.id`,
      [repoId, from, to],
    );
    return rows.map((r) => ({
      deploymentId: String(r.id),
      eventId: String(r.event_id),
      sha: r.sha,
      startedAt: toMs(r.started_at),
      payload: r.payload,
    }));
  }

  async relatedEvents(repoId: string, sha: string): Promise<RelatedEvent[]> {
    const main = await this.db.query<EventRow>(
      `SELECT type, occurred_at, actor, payload FROM events
        WHERE repo_id = $1 AND (
          (type = 'pull_request' AND (payload->'pull_request'->>'merge_commit_sha' = $2
                                      OR payload->'pull_request'->'head'->>'sha' = $2))
          OR (type = 'push' AND payload->>'after' = $2))
        ORDER BY occurred_at, id`,
      [repoId, sha],
    );
    const related = main.rows.map(toRelated);
    const shas = [sha, ...pullRequestHeadShas(related)];
    const checks = await this.db.query<EventRow>(
      `SELECT type, occurred_at, actor, payload FROM events
        WHERE repo_id = $1 AND type = 'check_run' AND payload->'check_run'->>'head_sha' = ANY($2::text[])
        ORDER BY occurred_at, id`,
      [repoId, shas],
    );
    return [...related, ...checks.rows.map(toRelated)];
  }

  async priorBlames(repoId: string, since: Date, before: Date, threshold: number): Promise<PriorBlame[]> {
    const { rows } = await this.db.query<{ event_id: string; change: { author?: unknown; files?: unknown; service_ids?: unknown } | null }>(
      `SELECT t.event_id, t.breakdown->'change' AS change FROM (
         SELECT DISTINCT ON (s.incident_id) s.event_id, s.score, s.breakdown
           FROM suspects s
           JOIN incidents i ON i.id = s.incident_id
           JOIN services sv ON sv.id = i.service_id
          WHERE sv.repo_id = $1 AND i.opened_at >= $2 AND i.opened_at < $3
          ORDER BY s.incident_id, s.score DESC, s.id
       ) t WHERE t.score >= $4`,
      [repoId, since, before, threshold],
    );
    const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
    return rows.map((r) => ({
      eventId: String(r.event_id),
      author: typeof r.change?.author === 'string' ? r.change.author : null,
      files: strings(r.change?.files),
      serviceIds: strings(r.change?.service_ids),
    }));
  }

  async writeSuspects(incidentId: string, rows: SuspectRow[], replace: boolean): Promise<boolean> {
    const client = await this.db.connect();
    let failed = false;
    try {
      await client.query('BEGIN');
      // Serializes concurrent correlation of the same incident.
      await client.query('SELECT id FROM incidents WHERE id = $1 FOR UPDATE', [incidentId]);
      const existing = await client.query('SELECT 1 FROM suspects WHERE incident_id = $1 LIMIT 1', [incidentId]);
      if (existing.rows.length > 0 && !replace) {
        await client.query('COMMIT');
        return false;
      }
      if (replace) await client.query('DELETE FROM suspects WHERE incident_id = $1', [incidentId]);
      await insertSuspects(client, incidentId, rows);
      await client.query('COMMIT');
      return true;
    } catch (err) {
      failed = true;
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release(failed);
    }
  }
}

async function insertSuspects(db: Queryable, incidentId: string, rows: SuspectRow[]): Promise<void> {
  if (rows.length === 0) return;
  await db.query(
    `INSERT INTO suspects (incident_id, event_id, score, breakdown)
     SELECT $1, x.event_id, x.score, x.breakdown
       FROM unnest($2::bigint[], $3::float8[], $4::jsonb[]) AS x(event_id, score, breakdown)
     ON CONFLICT (incident_id, event_id) DO NOTHING`,
    [incidentId, rows.map((r) => r.eventId), rows.map((r) => r.score), rows.map((r) => JSON.stringify(r.breakdown))],
  );
}
