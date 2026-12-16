import type { ChangeRiskConfig, RiskFactor, Signal } from './config';
import { PathMatcher } from './glob';

/** What the engine knows about one candidate deployment. */
export interface Change {
  eventId: string; // events.id of the deployment event (suspects.event_id)
  deploymentId: string; // deployments.id
  sha: string;
  startedAt: number; // epoch ms
  author: string | null;
  prNumber: number | null;
  files: string[];
  linesChanged: number;
  failedChecks: string[];
  skippedChecks: string[];
}

export interface ServiceInfo {
  id: string;
  name: string;
  pathPatterns: string[];
  dependsOn: string[]; // service ids
}

/** The top suspect of an earlier incident (used for the historical signal). */
export interface PriorBlame {
  eventId: string;
  author: string | null;
  files: string[];
  serviceIds: string[];
}

const clamp01 = (x: number) => (Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 0);

/** exp(-dt / tau) for 0 <= dt <= window; 0 for deployments after onset or outside the window. */
export function temporalScore(dtMs: number, tauMs: number, windowMs: number): number {
  if (!Number.isFinite(dtMs) || dtMs < 0 || dtMs > windowMs || tauMs <= 0) return 0;
  return Math.exp(-dtMs / tauMs);
}

/** Fraction of changed files matching the affected service's path_patterns; 0 with no files. */
export function serviceOverlapScore(files: readonly string[], pathPatterns: readonly string[]): number {
  if (files.length === 0) return 0;
  const m = new PathMatcher(pathPatterns);
  return files.filter((f) => m.matches(f)).length / files.length;
}

export interface RiskResult {
  score: number;
  factors: Record<RiskFactor, number>;
}

/** Weighted sum of the change-risk factors, each in [0, 1]. */
export function changeRiskScore(
  change: Pick<Change, 'files' | 'linesChanged' | 'failedChecks' | 'skippedChecks'>,
  cfg: ChangeRiskConfig,
): RiskResult {
  const migration = new PathMatcher(cfg.migrationPatterns);
  const config = new PathMatcher(cfg.configPatterns);
  const lines = Math.max(0, change.linesChanged);
  const factors: Record<RiskFactor, number> = {
    lines: clamp01(Math.log1p(lines) / Math.log1p(cfg.linesCap)),
    migration: change.files.some((f) => migration.matches(f)) ? 1 : 0,
    config: change.files.some((f) => config.matches(f)) ? 1 : 0,
    failed_check: change.failedChecks.length > 0 ? 1 : 0,
    skipped_check: change.skippedChecks.length > 0 ? 1 : 0,
  };
  let score = 0;
  for (const k of Object.keys(factors) as RiskFactor[]) score += cfg.factors[k] * factors[k];
  return { score: clamp01(score), factors };
}

/** Ids of services whose path_patterns match at least one changed file. */
export function changedServiceIds(files: readonly string[], services: readonly ServiceInfo[]): string[] {
  return services.filter((s) => {
    const m = new PathMatcher(s.pathPatterns);
    return files.some((f) => m.matches(f));
  }).map((s) => s.id);
}

/**
 * Number of depends_on hops from `fromId` to `toId` (0 for the same service),
 * or null when `fromId` does not (transitively) depend on `toId`.
 */
export function dependencyDistance(fromId: string, toId: string, services: readonly ServiceInfo[]): number | null {
  const byId = new Map(services.map((s) => [s.id, s]));
  const seen = new Set([fromId]);
  let frontier = [fromId];
  for (let d = 0; frontier.length > 0; d++) {
    if (frontier.includes(toId)) return d;
    const next: string[] = [];
    for (const id of frontier) {
      for (const dep of byId.get(id)?.dependsOn ?? []) {
        if (!seen.has(dep)) {
          seen.add(dep);
          next.push(dep);
        }
      }
    }
    frontier = next;
  }
  return null;
}

/**
 * 1 when the change touches the affected service, decay^d when the affected
 * service depends on a changed service d hops away, 0 when unrelated.
 * The best (closest) changed service wins.
 */
export function blastRadiusScore(
  affectedId: string,
  changedIds: readonly string[],
  services: readonly ServiceInfo[],
  decay: number,
): { score: number; distance: number | null } {
  let best: number | null = null;
  for (const id of changedIds) {
    const d = dependencyDistance(affectedId, id, services);
    if (d !== null && (best === null || d < best)) best = d;
  }
  return { score: best === null ? 0 : clamp01(decay ** best), distance: best };
}

const saturate = (n: number) => 1 - 0.5 ** n;

/**
 * Mean of three saturating counts (1 - 0.5^n) over earlier incidents' top
 * suspects: same author, a shared changed service, a shared file path.
 * Prior blames of this same deployment are ignored.
 */
export function historicalScore(
  change: Pick<Change, 'eventId' | 'author' | 'files'>,
  changedIds: readonly string[],
  prior: readonly PriorBlame[],
): { score: number; author: number; service: number; path: number } {
  const files = new Set(change.files);
  const svc = new Set(changedIds);
  let author = 0;
  let service = 0;
  let pathHits = 0;
  for (const p of prior) {
    if (p.eventId === change.eventId) continue;
    if (change.author !== null && p.author === change.author) author++;
    if (p.serviceIds.some((s) => svc.has(s))) service++;
    if (p.files.some((f) => files.has(f))) pathHits++;
  }
  const score = (saturate(author) + saturate(service) + saturate(pathHits)) / 3;
  return { score: clamp01(score), author, service, path: pathHits };
}

export interface SignalEntry {
  raw: number;
  weight: number;
  contribution: number;
}

/** score = sum(weight * raw), raw values clamped to [0, 1]; the result is in [0, 1]. */
export function combine(
  raw: Readonly<Record<Signal, number>>,
  weights: Readonly<Record<Signal, number>>,
): { score: number; signals: Record<Signal, SignalEntry> } {
  const signals = {} as Record<Signal, SignalEntry>;
  let score = 0;
  for (const k of Object.keys(weights) as Signal[]) {
    const r = clamp01(raw[k]);
    const contribution = weights[k] * r;
    signals[k] = { raw: r, weight: weights[k], contribution };
    score += contribution;
  }
  return { score: clamp01(score), signals };
}
