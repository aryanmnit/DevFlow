/**
 * DORA-style analytics, computed from raw rows so the maths is testable
 * without a database.
 */

export interface AnalyticsInput {
  /** Requested range; null bounds are taken from the data. */
  from: Date | null;
  to: Date | null;
  /** Deployments started inside the range. */
  deployments: { eventId: string; startedAt: Date }[];
  /** Highest-scoring suspect of each incident (any time), with the threshold it was scored against. */
  topSuspects: { incidentId: string; eventId: string; score: number; threshold: number }[];
  /** Merged pull requests (one row per PR). */
  pullRequests: { createdAt: Date; mergedAt: Date }[];
  /** Incidents opened inside the range. */
  incidents: { openedAt: Date; resolvedAt: Date | null }[];
}

export interface Analytics {
  from: string | null;
  to: string | null;
  deploymentFrequency: {
    total: number;
    days: number;
    perDay: number | null;
    daily: { date: string; count: number }[];
  };
  changeFailureRate: { failed: number; total: number; rate: number | null };
  prReviewTime: { count: number; meanHours: number | null; medianHours: number | null };
  resolutionTime: {
    count: number;
    unresolved: number;
    meanMinutes: number | null;
    medianMinutes: number | null;
  };
}

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

export function mean(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((s, v) => s + v, 0) / values.length;
}

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

const round = (v: number | null, digits = 4): number | null =>
  v === null ? null : Number(v.toFixed(digits));

const inRange = (t: Date, from: Date | null, to: Date | null): boolean =>
  (from === null || t >= from) && (to === null || t <= to);

/**
 * Change failure rate: deployments in the range that are some incident's top
 * suspect with score >= that suspect's threshold, divided by all deployments
 * in the range. Null when there are no deployments.
 */
export function changeFailureRate(
  deployments: AnalyticsInput['deployments'],
  topSuspects: AnalyticsInput['topSuspects'],
): Analytics['changeFailureRate'] {
  const blamed = new Set(topSuspects.filter((s) => s.score >= s.threshold).map((s) => s.eventId));
  const ids = new Set(deployments.map((d) => d.eventId));
  let failed = 0;
  for (const id of ids) if (blamed.has(id)) failed++;
  const total = ids.size;
  return { failed, total, rate: total === 0 ? null : round(failed / total) };
}

export function computeAnalytics(input: AnalyticsInput): Analytics {
  const deployments = input.deployments.filter((d) => inRange(d.startedAt, input.from, input.to));
  const incidents = input.incidents.filter((i) => inRange(i.openedAt, input.from, input.to));
  const prs = input.pullRequests.filter(
    (p) => inRange(p.mergedAt, input.from, input.to) && p.mergedAt >= p.createdAt,
  );

  // Frequency: deployments per day over the requested range, or over the
  // span of the deployments when no range is given. At least one day.
  const times = deployments.map((d) => d.startedAt.getTime());
  const fromMs = input.from?.getTime() ?? (times.length ? Math.min(...times) : null);
  const toMs = input.to?.getTime() ?? (times.length ? Math.max(...times) : null);
  const days = fromMs !== null && toMs !== null ? Math.max((toMs - fromMs) / DAY_MS, 1) : 0;
  const byDate = new Map<string, number>();
  for (const d of deployments) {
    const date = d.startedAt.toISOString().slice(0, 10);
    byDate.set(date, (byDate.get(date) ?? 0) + 1);
  }
  const daily = [...byDate.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, count]) => ({ date, count }));

  const review = prs.map((p) => (p.mergedAt.getTime() - p.createdAt.getTime()) / HOUR_MS);
  const resolved = incidents.filter((i) => i.resolvedAt !== null && i.resolvedAt >= i.openedAt);
  const resolution = resolved.map(
    (i) => ((i.resolvedAt as Date).getTime() - i.openedAt.getTime()) / MINUTE_MS,
  );

  return {
    from: input.from?.toISOString() ?? null,
    to: input.to?.toISOString() ?? null,
    deploymentFrequency: {
      total: deployments.length,
      days: round(days, 2) ?? 0,
      perDay: days > 0 ? round(deployments.length / days, 2) : null,
      daily,
    },
    changeFailureRate: changeFailureRate(deployments, input.topSuspects),
    prReviewTime: { count: prs.length, meanHours: round(mean(review), 2), medianHours: round(median(review), 2) },
    resolutionTime: {
      count: resolved.length,
      unresolved: incidents.filter((i) => i.resolvedAt === null).length,
      meanMinutes: round(mean(resolution), 1),
      medianMinutes: round(median(resolution), 1),
    },
  };
}
