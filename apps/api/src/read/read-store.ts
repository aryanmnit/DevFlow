import type { Pool } from 'pg';
import type { AnalyticsInput } from '../analytics/analytics';

/**
 * Read queries for the dashboard. Every query is parameterized; `repos` is
 * the caller's repository allow-list (null = all repositories).
 */

export type Repos = string[] | null;

export interface ServiceRow {
  id: string;
  name: string;
  repoId: string;
  repo: string;
  openIncidents: number;
  errorRate: number | null;
  latencyP95Ms: number | null;
  lastMetricAt: string | null;
}

export interface IncidentListRow {
  id: string;
  status: 'open' | 'resolved';
  openedAt: string;
  resolvedAt: string | null;
  serviceId: string;
  service: string;
  repoId: string;
  repo: string;
  metric: string | null;
  anomalyScore: number | null;
  suspectCount: number;
  topScore: number | null;
  threshold: number | null;
  /** The engine's answer: the top suspect is at or above the threshold, or not. */
  answer: 'deployment' | 'no_deployment';
  summaryValidated: boolean | null;
  confidence: string | null;
}

export interface SuspectRow {
  id: string;
  eventId: string;
  score: number;
  breakdown: unknown;
  actor: string | null;
  sha: string | null;
  startedAt: string | null;
  prTitle: string | null;
}

export interface IncidentDetail extends IncidentListRow {
  anomaly: {
    id: string;
    metric: string;
    score: number;
    onsetAt: string;
    evidence: unknown;
  } | null;
  suspects: SuspectRow[];
  summary: {
    id: string;
    json: unknown;
    validated: boolean;
    model: string;
    createdAt: string;
  } | null;
}

export interface DeploymentRow {
  id: string;
  eventId: string;
  sha: string;
  status: string;
  startedAt: string | null;
  finishedAt: string | null;
  repoId: string | null;
  repo: string | null;
  actor: string | null;
  environment: string | null;
  prNumber: number | null;
  prTitle: string | null;
}

export interface MetricPoint {
  time: string;
  serviceId: string;
  service: string;
  metric: string;
  value: number;
}

export interface DeadLetterRow {
  id: string;
  eventId: string | null;
  deliveryId: string | null;
  type: string | null;
  error: string;
  attempts: number;
  failedAt: string;
  replayedAt: string | null;
}

export interface IncidentFilter {
  status: 'open' | 'resolved' | null;
  repo: string | null;
  limit: number;
}

export interface RangeFilter {
  repo: string | null;
  from: Date | null;
  to: Date | null;
  limit: number;
}

export interface MetricFilter {
  service: string | null;
  from: Date;
  to: Date;
  bucketSeconds: number;
}

/** Abstract class so tests can bind an in-memory implementation. */
export abstract class ReadStore {
  abstract services(repos: Repos): Promise<ServiceRow[]>;
  abstract incidents(filter: IncidentFilter, repos: Repos): Promise<IncidentListRow[]>;
  abstract incident(id: string, repos: Repos): Promise<IncidentDetail | null>;
  abstract deployments(filter: RangeFilter, repos: Repos): Promise<DeploymentRow[]>;
  /** Latest metric time at or before now, for the service (or any service). */
  abstract latestMetricTime(service: string | null, repos: Repos): Promise<Date | null>;
  abstract metrics(filter: MetricFilter, repos: Repos): Promise<MetricPoint[]>;
  abstract analyticsInput(repo: string | null, from: Date | null, to: Date | null, repos: Repos): Promise<AnalyticsInput>;
  abstract deadLetters(repos: Repos): Promise<DeadLetterRow[]>;
  abstract ping(): Promise<void>;
}

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);
const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const parseTime = (v: unknown): Date | null => {
  if (typeof v !== 'string') return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : new Date(t);
};

const PR_TITLE_LATERAL = `LEFT JOIN LATERAL (
    SELECT pe.payload->'pull_request'->>'title' AS title,
           pe.payload->'pull_request'->>'number' AS number
      FROM events pe
     WHERE pe.repo_id = e.repo_id AND pe.type = 'pull_request'
       AND pe.payload->'pull_request'->>'merge_commit_sha' = d.sha
     ORDER BY pe.occurred_at DESC, pe.id DESC
     LIMIT 1) pr ON true`;

const INCIDENT_SELECT = `SELECT i.id, i.status, i.opened_at, i.resolved_at, i.service_id,
       s.name AS service, s.repo_id, r.name AS repo,
       a.metric, a.score AS anomaly_score,
       (SELECT count(*) FROM suspects x WHERE x.incident_id = i.id)::int AS suspect_count,
       ts.score AS top_score, ts.threshold,
       sm.validated AS summary_validated, sm.confidence
  FROM incidents i
  JOIN services s ON s.id = i.service_id
  JOIN repositories r ON r.id = s.repo_id
  LEFT JOIN anomalies a ON a.incident_id = i.id AND a.dedupe_key = i.dedupe_key
  LEFT JOIN LATERAL (
    SELECT x.score, (x.breakdown->>'threshold')::float8 AS threshold
      FROM suspects x WHERE x.incident_id = i.id
     ORDER BY x.score DESC, x.id LIMIT 1) ts ON true
  LEFT JOIN LATERAL (
    SELECT y.validated, y.json->>'confidence' AS confidence
      FROM summaries y WHERE y.incident_id = i.id
     ORDER BY y.created_at DESC, y.id DESC LIMIT 1) sm ON true`;

interface IncidentDbRow {
  id: string;
  status: 'open' | 'resolved';
  opened_at: Date;
  resolved_at: Date | null;
  service_id: string;
  service: string;
  repo_id: string;
  repo: string;
  metric: string | null;
  anomaly_score: number | null;
  suspect_count: number;
  top_score: number | null;
  threshold: number | null;
  summary_validated: boolean | null;
  confidence: string | null;
}

function toIncident(r: IncidentDbRow): IncidentListRow {
  const topScore = num(r.top_score);
  const threshold = num(r.threshold);
  return {
    id: String(r.id),
    status: r.status,
    openedAt: r.opened_at.toISOString(),
    resolvedAt: iso(r.resolved_at),
    serviceId: String(r.service_id),
    service: r.service,
    repoId: String(r.repo_id),
    repo: r.repo,
    metric: r.metric,
    anomalyScore: num(r.anomaly_score),
    suspectCount: Number(r.suspect_count),
    topScore,
    threshold,
    answer: topScore !== null && threshold !== null && topScore >= threshold ? 'deployment' : 'no_deployment',
    summaryValidated: r.summary_validated,
    confidence: r.confidence,
  };
}

export class PgReadStore extends ReadStore {
  constructor(private readonly pool: Pool) {
    super();
  }

  async ping(): Promise<void> {
    await this.pool.query('SELECT 1');
  }

  async services(repos: Repos): Promise<ServiceRow[]> {
    const { rows } = await this.pool.query<{
      id: string;
      name: string;
      repo_id: string;
      repo: string;
      open_incidents: number;
      error_rate: number | null;
      latency: number | null;
      last_at: Date | null;
    }>(
      `SELECT s.id, s.name, s.repo_id, r.name AS repo,
              (SELECT count(*) FROM incidents i WHERE i.service_id = s.id AND i.status = 'open')::int AS open_incidents,
              er.value AS error_rate, lat.value AS latency, GREATEST(er.time, lat.time) AS last_at
         FROM services s
         JOIN repositories r ON r.id = s.repo_id
         LEFT JOIN LATERAL (SELECT m.value, m.time FROM metrics m
                             WHERE m.service_id = s.id AND m.name = 'error_rate' AND m.time <= now()
                             ORDER BY m.time DESC LIMIT 1) er ON true
         LEFT JOIN LATERAL (SELECT m.value, m.time FROM metrics m
                             WHERE m.service_id = s.id AND m.name = 'latency_p95_ms' AND m.time <= now()
                             ORDER BY m.time DESC LIMIT 1) lat ON true
        WHERE ($1::bigint[] IS NULL OR s.repo_id = ANY($1::bigint[]))
        ORDER BY r.name, s.name`,
      [repos],
    );
    return rows.map((r) => ({
      id: String(r.id),
      name: r.name,
      repoId: String(r.repo_id),
      repo: r.repo,
      openIncidents: Number(r.open_incidents),
      errorRate: num(r.error_rate),
      latencyP95Ms: num(r.latency),
      lastMetricAt: iso(r.last_at),
    }));
  }

  async incidents(filter: IncidentFilter, repos: Repos): Promise<IncidentListRow[]> {
    const { rows } = await this.pool.query<IncidentDbRow>(
      `${INCIDENT_SELECT}
        WHERE ($1::text IS NULL OR i.status = $1)
          AND ($2::bigint IS NULL OR s.repo_id = $2)
          AND ($3::bigint[] IS NULL OR s.repo_id = ANY($3::bigint[]))
        ORDER BY i.opened_at DESC, i.id DESC
        LIMIT $4`,
      [filter.status, filter.repo, repos, filter.limit],
    );
    return rows.map(toIncident);
  }

  async incident(id: string, repos: Repos): Promise<IncidentDetail | null> {
    const inc = await this.pool.query<IncidentDbRow>(
      `${INCIDENT_SELECT}
        WHERE i.id = $1 AND ($2::bigint[] IS NULL OR s.repo_id = ANY($2::bigint[]))`,
      [id, repos],
    );
    const row = inc.rows[0];
    if (!row) return null;
    const anomaly = await this.pool.query<{ id: string; metric: string; score: number; onset_at: Date; evidence: unknown }>(
      `SELECT a.id, a.metric, a.score, a.onset_at, a.evidence
         FROM anomalies a JOIN incidents i ON i.id = a.incident_id
        WHERE a.incident_id = $1
        ORDER BY (a.dedupe_key = i.dedupe_key) DESC, a.onset_at, a.id
        LIMIT 1`,
      [id],
    );
    const suspects = await this.pool.query<{
      id: string;
      event_id: string;
      score: number;
      breakdown: unknown;
      actor: string | null;
      sha: string | null;
      started_at: Date | null;
      title: string | null;
    }>(
      `SELECT s.id, s.event_id, s.score, s.breakdown, e.actor, d.sha, d.started_at, pr.title
         FROM suspects s
         JOIN events e ON e.id = s.event_id
         LEFT JOIN deployments d ON d.event_id = s.event_id
         ${PR_TITLE_LATERAL}
        WHERE s.incident_id = $1
        ORDER BY (s.breakdown->>'rank')::int NULLS LAST, s.score DESC, s.id`,
      [id],
    );
    const summary = await this.pool.query<{ id: string; json: unknown; validated: boolean; model: string; created_at: Date }>(
      `SELECT id, json, validated, model, created_at FROM summaries
        WHERE incident_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1`,
      [id],
    );
    const a = anomaly.rows[0];
    const sm = summary.rows[0];
    return {
      ...toIncident(row),
      anomaly: a
        ? { id: String(a.id), metric: a.metric, score: Number(a.score), onsetAt: a.onset_at.toISOString(), evidence: a.evidence }
        : null,
      suspects: suspects.rows.map((s) => ({
        id: String(s.id),
        eventId: String(s.event_id),
        score: Number(s.score),
        breakdown: s.breakdown,
        actor: s.actor,
        sha: s.sha,
        startedAt: iso(s.started_at),
        prTitle: s.title,
      })),
      summary: sm
        ? { id: String(sm.id), json: sm.json, validated: sm.validated, model: sm.model, createdAt: sm.created_at.toISOString() }
        : null,
    };
  }

  async deployments(filter: RangeFilter, repos: Repos): Promise<DeploymentRow[]> {
    const { rows } = await this.pool.query<{
      id: string;
      event_id: string;
      sha: string;
      status: string;
      started_at: Date | null;
      finished_at: Date | null;
      repo_id: string | null;
      repo: string | null;
      actor: string | null;
      environment: string | null;
      number: string | null;
      title: string | null;
    }>(
      `SELECT d.id, d.event_id, d.sha, d.status, d.started_at, d.finished_at,
              e.repo_id, r.name AS repo, e.actor,
              e.payload->'deployment'->>'environment' AS environment,
              pr.number, pr.title
         FROM deployments d
         JOIN events e ON e.id = d.event_id
         LEFT JOIN repositories r ON r.id = e.repo_id
         ${PR_TITLE_LATERAL}
        WHERE ($1::bigint IS NULL OR e.repo_id = $1)
          AND ($2::timestamptz IS NULL OR d.started_at >= $2)
          AND ($3::timestamptz IS NULL OR d.started_at <= $3)
          AND ($4::bigint[] IS NULL OR e.repo_id = ANY($4::bigint[]))
        ORDER BY d.started_at DESC NULLS LAST, d.id DESC
        LIMIT $5`,
      [filter.repo, filter.from, filter.to, repos, filter.limit],
    );
    return rows.map((r) => {
      const n = r.number === null ? NaN : Number(r.number);
      return {
        id: String(r.id),
        eventId: String(r.event_id),
        sha: r.sha,
        status: r.status,
        startedAt: iso(r.started_at),
        finishedAt: iso(r.finished_at),
        repoId: str(r.repo_id),
        repo: r.repo,
        actor: r.actor,
        environment: r.environment,
        prNumber: Number.isSafeInteger(n) ? n : null,
        prTitle: r.title,
      };
    });
  }

  async latestMetricTime(service: string | null, repos: Repos): Promise<Date | null> {
    const { rows } = await this.pool.query<{ t: Date | null }>(
      `SELECT max(m.time) AS t FROM metrics m JOIN services s ON s.id = m.service_id
        WHERE m.time <= now()
          AND ($1::bigint IS NULL OR m.service_id = $1)
          AND ($2::bigint[] IS NULL OR s.repo_id = ANY($2::bigint[]))`,
      [service, repos],
    );
    return rows[0]?.t ?? null;
  }

  async metrics(filter: MetricFilter, repos: Repos): Promise<MetricPoint[]> {
    const { rows } = await this.pool.query<{ t: Date; service_id: string; service: string; name: string; value: number }>(
      `SELECT time_bucket(make_interval(secs => $1), m.time) AS t, m.service_id, s.name AS service, m.name,
              avg(m.value) AS value
         FROM metrics m JOIN services s ON s.id = m.service_id
        WHERE m.time >= $2 AND m.time <= $3
          AND ($4::bigint IS NULL OR m.service_id = $4)
          AND ($5::bigint[] IS NULL OR s.repo_id = ANY($5::bigint[]))
        GROUP BY 1, 2, 3, 4
        ORDER BY 1, 2, 4`,
      [filter.bucketSeconds, filter.from, filter.to, filter.service, repos],
    );
    return rows.map((r) => ({
      time: r.t.toISOString(),
      serviceId: String(r.service_id),
      service: r.service,
      metric: r.name,
      value: Number(r.value),
    }));
  }

  async analyticsInput(repo: string | null, from: Date | null, to: Date | null, repos: Repos): Promise<AnalyticsInput> {
    const deployments = await this.pool.query<{ event_id: string; started_at: Date }>(
      `SELECT d.event_id, d.started_at FROM deployments d JOIN events e ON e.id = d.event_id
        WHERE d.started_at IS NOT NULL
          AND ($1::bigint IS NULL OR e.repo_id = $1)
          AND ($2::timestamptz IS NULL OR d.started_at >= $2)
          AND ($3::timestamptz IS NULL OR d.started_at <= $3)
          AND ($4::bigint[] IS NULL OR e.repo_id = ANY($4::bigint[]))`,
      [repo, from, to, repos],
    );
    const top = await this.pool.query<{ incident_id: string; event_id: string; score: number; threshold: number | null }>(
      `SELECT DISTINCT ON (x.incident_id) x.incident_id, x.event_id, x.score,
              (x.breakdown->>'threshold')::float8 AS threshold
         FROM suspects x
         JOIN incidents i ON i.id = x.incident_id
         JOIN services s ON s.id = i.service_id
        WHERE ($1::bigint IS NULL OR s.repo_id = $1)
          AND ($2::bigint[] IS NULL OR s.repo_id = ANY($2::bigint[]))
        ORDER BY x.incident_id, x.score DESC, x.id`,
      [repo, repos],
    );
    // One row per PR: the latest event carries merged_at. Timestamps are
    // parsed in TypeScript because payloads are untrusted.
    const prs = await this.pool.query<{ created_at: unknown; merged_at: unknown }>(
      `SELECT DISTINCT ON (e.repo_id, e.payload->'pull_request'->>'number')
              e.payload->'pull_request'->>'created_at' AS created_at,
              e.payload->'pull_request'->>'merged_at' AS merged_at
         FROM events e
        WHERE e.type = 'pull_request'
          AND ($1::bigint IS NULL OR e.repo_id = $1)
          AND ($2::bigint[] IS NULL OR e.repo_id = ANY($2::bigint[]))
        ORDER BY e.repo_id, e.payload->'pull_request'->>'number', e.occurred_at DESC, e.id DESC`,
      [repo, repos],
    );
    const incidents = await this.pool.query<{ opened_at: Date; resolved_at: Date | null }>(
      `SELECT i.opened_at, i.resolved_at FROM incidents i JOIN services s ON s.id = i.service_id
        WHERE ($1::bigint IS NULL OR s.repo_id = $1)
          AND ($2::timestamptz IS NULL OR i.opened_at >= $2)
          AND ($3::timestamptz IS NULL OR i.opened_at <= $3)
          AND ($4::bigint[] IS NULL OR s.repo_id = ANY($4::bigint[]))`,
      [repo, from, to, repos],
    );
    const pullRequests: AnalyticsInput['pullRequests'] = [];
    for (const p of prs.rows) {
      const createdAt = parseTime(p.created_at);
      const mergedAt = parseTime(p.merged_at);
      if (createdAt && mergedAt) pullRequests.push({ createdAt, mergedAt });
    }
    return {
      from,
      to,
      deployments: deployments.rows.map((d) => ({ eventId: String(d.event_id), startedAt: d.started_at })),
      topSuspects: top.rows.map((t) => ({
        incidentId: String(t.incident_id),
        eventId: String(t.event_id),
        score: Number(t.score),
        threshold: t.threshold === null ? DEFAULT_THRESHOLD : Number(t.threshold),
      })),
      pullRequests,
      incidents: incidents.rows.map((i) => ({ openedAt: i.opened_at, resolvedAt: i.resolved_at })),
    };
  }

  async deadLetters(repos: Repos): Promise<DeadLetterRow[]> {
    const { rows } = await this.pool.query<{
      id: string;
      event_id: string | null;
      delivery_id: string | null;
      type: string | null;
      error: string;
      attempts: number;
      failed_at: Date;
      replayed_at: Date | null;
    }>(
      `SELECT d.id, d.event_id, e.delivery_id, e.type, d.error, d.attempts, d.failed_at, d.replayed_at
         FROM dead_letters d
         LEFT JOIN events e ON e.id = d.event_id
        WHERE $1::bigint[] IS NULL OR e.repo_id = ANY($1::bigint[])
        ORDER BY d.failed_at DESC, d.id DESC
        LIMIT 500`,
      [repos],
    );
    return rows.map((r) => ({
      id: String(r.id),
      eventId: str(r.event_id),
      deliveryId: r.delivery_id,
      type: r.type,
      error: r.error,
      attempts: Number(r.attempts),
      failedAt: r.failed_at.toISOString(),
      replayedAt: iso(r.replayed_at),
    }));
  }
}

/** Same default as the worker's CORRELATION_THRESHOLD; used only when a breakdown lacks one. */
export const DEFAULT_THRESHOLD = 0.3;
