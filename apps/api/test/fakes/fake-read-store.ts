import type { AnalyticsInput } from '../../src/analytics/analytics';
import {
  type DeadLetterRow,
  type DeploymentRow,
  type IncidentDetail,
  type IncidentFilter,
  type IncidentListRow,
  type MetricPoint,
  ReadStore,
  type Repos,
  type ServiceRow,
} from '../../src/read/read-store';

const allowed = (repos: Repos, repoId: string) => repos === null || repos.includes(repoId);

/** In-memory ReadStore with one incident per repository id in `incidentsByRepo`. */
export class FakeReadStore extends ReadStore {
  readonly calls: { method: string; repos: Repos }[] = [];
  incidentRows: IncidentListRow[] = [
    {
      id: '1',
      status: 'open',
      openedAt: '2025-01-06T10:00:00.000Z',
      resolvedAt: null,
      serviceId: '1',
      service: 'payments',
      repoId: '1',
      repo: 'acme/shop',
      metric: 'error_rate',
      anomalyScore: 12,
      suspectCount: 0,
      topScore: null,
      threshold: null,
      answer: 'no_deployment',
      summaryValidated: null,
      confidence: null,
    },
    {
      id: '2',
      status: 'resolved',
      openedAt: '2025-01-06T12:00:00.000Z',
      resolvedAt: '2025-01-06T12:30:00.000Z',
      serviceId: '5',
      service: 'billing',
      repoId: '2',
      repo: 'acme/billing',
      metric: 'error_rate',
      anomalyScore: 9,
      suspectCount: 0,
      topScore: null,
      threshold: null,
      answer: 'no_deployment',
      summaryValidated: null,
      confidence: null,
    },
  ];
  analytics: AnalyticsInput = { from: null, to: null, deployments: [], topSuspects: [], pullRequests: [], incidents: [] };

  async ping(): Promise<void> {}

  async services(repos: Repos): Promise<ServiceRow[]> {
    this.calls.push({ method: 'services', repos });
    return [];
  }

  async incidents(filter: IncidentFilter, repos: Repos): Promise<IncidentListRow[]> {
    this.calls.push({ method: 'incidents', repos });
    return this.incidentRows.filter(
      (r) => allowed(repos, r.repoId) && (filter.status === null || r.status === filter.status) && (filter.repo === null || r.repoId === filter.repo),
    );
  }

  async incident(id: string, repos: Repos): Promise<IncidentDetail | null> {
    this.calls.push({ method: 'incident', repos });
    const row = this.incidentRows.find((r) => r.id === id && allowed(repos, r.repoId));
    return row ? { ...row, anomaly: null, suspects: [], summary: null } : null;
  }

  async deployments(_f: unknown, repos: Repos): Promise<DeploymentRow[]> {
    this.calls.push({ method: 'deployments', repos });
    return [];
  }

  async latestMetricTime(_service: string | null, repos: Repos): Promise<Date | null> {
    this.calls.push({ method: 'latestMetricTime', repos });
    return null;
  }

  async metrics(_f: unknown, repos: Repos): Promise<MetricPoint[]> {
    this.calls.push({ method: 'metrics', repos });
    return [];
  }

  async analyticsInput(_repo: string | null, from: Date | null, to: Date | null, repos: Repos): Promise<AnalyticsInput> {
    this.calls.push({ method: 'analytics', repos });
    return { ...this.analytics, from, to };
  }

  async deadLetters(repos: Repos): Promise<DeadLetterRow[]> {
    this.calls.push({ method: 'dlq', repos });
    return [];
  }
}
