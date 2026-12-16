import type { CorrelationConfig, Signal } from './config';
import { buildChange, type DeploymentCandidate, type RelatedEvent } from './change';
import {
  blastRadiusScore,
  changeRiskScore,
  changedServiceIds,
  combine,
  historicalScore,
  serviceOverlapScore,
  temporalScore,
  type Change,
  type PriorBlame,
  type ServiceInfo,
  type SignalEntry,
} from './signals';

/** The incident being correlated; onsetAt is the opening anomaly's onset (incidents.opened_at). */
export interface IncidentRef {
  id: string;
  serviceId: string;
  metric: string;
  onsetAt: number;
}

export interface SuspectRow {
  eventId: string;
  score: number;
  breakdown: SuspectBreakdown;
}

/** The suspects.breakdown document. */
export interface SuspectBreakdown {
  rank: number;
  threshold: number;
  signals: Record<Signal, SignalEntry & { detail: Record<string, unknown> }>;
  change: {
    deployment_id: string;
    sha: string;
    started_at: string;
    author: string | null;
    pr_number: number | null;
    files: string[];
    lines_changed: number;
    failed_checks: string[];
    skipped_checks: string[];
    service_ids: string[];
  };
}

export interface CorrelationStore {
  /** The affected service and every service in its repository. Null if the service does not exist. */
  loadServices(serviceId: string): Promise<{ repoId: string; services: ServiceInfo[] } | null>;
  /** Deployments in the repository with started_at in [from, to]. */
  listCandidates(repoId: string, from: Date, to: Date): Promise<DeploymentCandidate[]>;
  /** pull_request, push and check_run events for the deployment's sha. */
  relatedEvents(repoId: string, sha: string): Promise<RelatedEvent[]>;
  /** Top suspect (score >= threshold) of each incident in the repository opened in [since, before). */
  priorBlames(repoId: string, since: Date, before: Date, threshold: number): Promise<PriorBlame[]>;
  /**
   * Writes the incident's suspects in one transaction. Returns false (and
   * writes nothing) when suspects already exist and `replace` is false.
   */
  writeSuspects(incidentId: string, rows: SuspectRow[], replace: boolean): Promise<boolean>;
}

export type CorrelationAnswer = 'deployment' | 'no_deployment';

export interface CorrelationResult {
  incidentId: string;
  /** no_deployment when there are no candidates or the top score is below the threshold. */
  answer: CorrelationAnswer;
  suspects: SuspectRow[];
  written: boolean;
}

const iso = (ms: number) => new Date(ms).toISOString();

export interface ScoredChange {
  eventId: string;
  score: number;
  breakdown: Omit<SuspectBreakdown, 'rank'>;
}

/** Scores one candidate. Pure; exported for tests. */
export function scoreChange(
  change: Change,
  incident: IncidentRef,
  services: readonly ServiceInfo[],
  prior: readonly PriorBlame[],
  cfg: CorrelationConfig,
): ScoredChange {
  const affected = services.find((s) => s.id === incident.serviceId);
  const changed = changedServiceIds(change.files, services);
  const dt = incident.onsetAt - change.startedAt;
  const temporal = temporalScore(dt, cfg.tauMs, cfg.lookbackMs);
  const overlap = serviceOverlapScore(change.files, affected?.pathPatterns ?? []);
  const risk = changeRiskScore(change, cfg.changeRisk);
  const blast = blastRadiusScore(incident.serviceId, changed, services, cfg.blastDecay);
  const hist = historicalScore(change, changed, prior);
  const { score, signals } = combine(
    { temporal, service_overlap: overlap, change_risk: risk.score, blast_radius: blast.score, historical: hist.score },
    cfg.weights,
  );
  const detail: Record<Signal, Record<string, unknown>> = {
    temporal: { dt_ms: dt, tau_ms: cfg.tauMs, lookback_ms: cfg.lookbackMs },
    service_overlap: {
      matched_files: change.files.filter((f) => serviceOverlapScore([f], affected?.pathPatterns ?? []) === 1).length,
      total_files: change.files.length,
    },
    change_risk: { ...risk.factors, lines_changed: change.linesChanged },
    blast_radius: { distance: blast.distance, decay: cfg.blastDecay },
    historical: { author_matches: hist.author, service_matches: hist.service, path_matches: hist.path, prior_incidents: prior.length },
  };
  const withDetail = {} as SuspectBreakdown['signals'];
  for (const k of Object.keys(signals) as Signal[]) withDetail[k] = { ...signals[k], detail: detail[k] };
  return {
    eventId: change.eventId,
    score,
    breakdown: {
      threshold: cfg.threshold,
      signals: withDetail,
      change: {
        deployment_id: change.deploymentId,
        sha: change.sha,
        started_at: iso(change.startedAt),
        author: change.author,
        pr_number: change.prNumber,
        files: change.files,
        lines_changed: change.linesChanged,
        failed_checks: change.failedChecks,
        skipped_checks: change.skippedChecks,
        service_ids: changed,
      },
    },
  };
}

/** Highest score first; ties go to the more recent deployment, then the lower event id. */
function rank(rows: readonly ScoredChange[]): SuspectRow[] {
  const sorted = [...rows].sort(
    (a, b) =>
      b.score - a.score ||
      Date.parse(b.breakdown.change.started_at) - Date.parse(a.breakdown.change.started_at) ||
      Number(a.eventId) - Number(b.eventId),
  );
  return sorted.map((r, i) => ({ ...r, breakdown: { rank: i + 1, ...r.breakdown } }));
}

export function answerFor(suspects: readonly Pick<SuspectRow, 'score'>[], threshold: number): CorrelationAnswer {
  return suspects.length > 0 && suspects[0]!.score >= threshold ? 'deployment' : 'no_deployment';
}

/**
 * Scores every deployment started in [onset - lookback, onset] and writes
 * one suspects row per candidate. `replace` recomputes existing suspects.
 */
export async function correlateIncident(
  store: CorrelationStore,
  cfg: CorrelationConfig,
  incident: IncidentRef,
  replace = false,
): Promise<CorrelationResult> {
  const loaded = await store.loadServices(incident.serviceId);
  if (!loaded) return { incidentId: incident.id, answer: 'no_deployment', suspects: [], written: false };
  const { repoId, services } = loaded;
  const onset = new Date(incident.onsetAt);
  const candidates = await store.listCandidates(repoId, new Date(incident.onsetAt - cfg.lookbackMs), onset);
  const prior = await store.priorBlames(repoId, new Date(incident.onsetAt - cfg.historyMs), onset, cfg.threshold);
  const scored: ScoredChange[] = [];
  for (const d of candidates) {
    const change = buildChange(d, await store.relatedEvents(repoId, d.sha));
    scored.push(scoreChange(change, incident, services, prior, cfg));
  }
  const suspects = rank(scored);
  const written = await store.writeSuspects(incident.id, suspects, replace);
  return { incidentId: incident.id, answer: answerFor(suspects, cfg.threshold), suspects, written };
}
