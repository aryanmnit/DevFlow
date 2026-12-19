/** Response shapes of the DevFlow API (apps/api/src/read/read-store.ts). */

export type Role = 'admin' | 'viewer';

export interface Me {
  sub: string;
  role: Role;
  repos: string[] | null;
  exp: number | null;
}

export interface Service {
  id: string;
  name: string;
  repoId: string;
  repo: string;
  openIncidents: number;
  errorRate: number | null;
  latencyP95Ms: number | null;
  lastMetricAt: string | null;
}

export interface IncidentRow {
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
  answer: 'deployment' | 'no_deployment';
  summaryValidated: boolean | null;
  confidence: string | null;
}

export const SIGNALS = ['temporal', 'service_overlap', 'change_risk', 'blast_radius', 'historical'] as const;
export type Signal = (typeof SIGNALS)[number];

export interface SignalEntry {
  raw: number;
  weight: number;
  contribution: number;
  detail?: Record<string, unknown>;
}

export interface Breakdown {
  rank?: number;
  threshold?: number;
  signals?: Partial<Record<Signal, SignalEntry>>;
  change?: {
    deployment_id?: string;
    sha?: string;
    started_at?: string;
    author?: string | null;
    pr_number?: number | null;
    files?: string[];
    lines_changed?: number;
    failed_checks?: string[];
    skipped_checks?: string[];
  };
}

export interface Suspect {
  id: string;
  eventId: string;
  score: number;
  breakdown: Breakdown;
  actor: string | null;
  sha: string | null;
  startedAt: string | null;
  prTitle: string | null;
}

export interface SummaryJson {
  summary: string;
  likely_cause: { suspect_id: string | null; reasoning: string };
  evidence: { claim: string; cites: string[] }[];
  confidence: 'low' | 'medium' | 'high';
  unknowns: string[];
  next_steps: string[];
}

export interface IncidentDetail extends IncidentRow {
  anomaly: {
    id: string;
    metric: string;
    score: number;
    onsetAt: string;
    evidence: { baseline?: number; observed?: number; end_at?: string } | null;
  } | null;
  suspects: Suspect[];
  summary: { id: string; json: SummaryJson; validated: boolean; model: string; createdAt: string } | null;
}

export interface Deployment {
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

export interface MetricsResponse {
  from: string | null;
  to: string | null;
  bucketSeconds: number;
  points: MetricPoint[];
}

export interface DeadLetter {
  id: string;
  eventId: string | null;
  deliveryId: string | null;
  type: string | null;
  error: string;
  attempts: number;
  failedAt: string;
  replayedAt: string | null;
}

export interface Analytics {
  from: string | null;
  to: string | null;
  deploymentFrequency: { total: number; days: number; perDay: number | null; daily: { date: string; count: number }[] };
  changeFailureRate: { failed: number; total: number; rate: number | null };
  prReviewTime: { count: number; meanHours: number | null; medianHours: number | null };
  resolutionTime: { count: number; unresolved: number; meanMinutes: number | null; medianMinutes: number | null };
}
