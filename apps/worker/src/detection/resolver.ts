import type { IncidentStore, OpenIncident, SeriesPoint } from './incident-store';

/** True when |value - baseline| < threshold * scale, i.e. the point would not score as anomalous. */
export function withinBaseline(value: number, inc: Pick<OpenIncident, 'baseline' | 'scale' | 'threshold'>): boolean {
  return Math.abs(value - inc.baseline) < inc.threshold * inc.scale;
}

/**
 * Returns the time at which the metric had stayed within baseline for
 * `quietMs` after onset, or null if that has not happened yet. Any point
 * outside baseline restarts the quiet period.
 */
export function findResolution(
  points: readonly SeriesPoint[],
  inc: Pick<OpenIncident, 'onsetAt' | 'baseline' | 'scale' | 'threshold'>,
  quietMs: number,
): number | null {
  let quietStart: number | null = null;
  for (const p of points) {
    if (p.time <= inc.onsetAt) continue;
    if (!withinBaseline(p.value, inc)) {
      quietStart = null;
      continue;
    }
    quietStart ??= p.time;
    if (p.time - quietStart >= quietMs) return p.time;
  }
  return null;
}

/** Resolves every open incident whose metric has returned to baseline by `now`. */
export async function resolveOpenIncidents(
  store: IncidentStore,
  now: number,
  quietMs: number,
  series?: { serviceId: string; metric: string },
  onResolved?: (incidentId: string) => void,
): Promise<number> {
  let resolved = 0;
  for (const inc of await store.listOpenIncidents(series)) {
    const points = await store.readSeries(inc.serviceId, inc.metric, new Date(inc.onsetAt), new Date(now));
    const at = findResolution(points, inc, quietMs);
    if (at !== null && (await store.resolve(inc.id, new Date(at)))) {
      resolved++;
      onResolved?.(inc.id);
    }
  }
  return resolved;
}
