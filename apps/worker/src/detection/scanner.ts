import type { DetectRequest, DetectResult } from '@devflow/detector';
import type { Logger } from '../logger';
import type { IncidentStore } from './incident-store';
import { resolveOpenIncidents } from './resolver';

/** Metric names as stored in metrics.name. */
export const DETECTION_METRICS = ['error_rate', 'latency_p95_ms'] as const;

export interface DetectorPort {
  detectAnomalies(req: DetectRequest): Promise<DetectResult>;
}

export interface ScanResult {
  series: number;
  failedSeries: number;
  points: number;
  anomalies: number;
  incidentsCreated: number;
  anomaliesLinked: number;
  incidentsResolved: number;
}

function errorFields(err: unknown): { error: string; code?: number } {
  const code = (err as { code?: unknown })?.code;
  return { error: err instanceof Error ? err.name : typeof err, ...(typeof code === 'number' ? { code } : {}) };
}

/**
 * Scans every service and metric over [from, to], records each anomaly (new
 * incident, or linked to the open incident for that series), then
 * auto-resolves open incidents as of `to`.
 * A failing series is logged and skipped so one bad call does not stop the scan.
 */
export async function scanRange(
  deps: { detector: DetectorPort; store: IncidentStore; logger: Logger },
  from: Date,
  to: Date,
  resolveQuietMs: number,
): Promise<ScanResult> {
  const result: ScanResult = { series: 0, failedSeries: 0, points: 0, anomalies: 0, incidentsCreated: 0, anomaliesLinked: 0, incidentsResolved: 0 };
  for (const serviceId of await deps.store.listServiceIds()) {
    for (const metric of DETECTION_METRICS) {
      result.series++;
      let res: DetectResult;
      try {
        res = await deps.detector.detectAnomalies({ serviceId, metric, from, to });
      } catch (err) {
        result.failedSeries++;
        deps.logger.error('detector call failed', { serviceId, metric, ...errorFields(err) });
        continue;
      }
      result.points += res.pointsProcessed;
      for (const anomaly of [...res.anomalies].sort((x, y) => x.onsetAt - y.onsetAt)) {
        result.anomalies++;
        // Close incidents that had already recovered before this onset, so a
        // later, separate fault is not linked to them.
        result.incidentsResolved += await resolveOpenIncidents(deps.store, anomaly.onsetAt, resolveQuietMs, {
          serviceId,
          metric,
        });
        const { outcome, dedupeKey, incidentId } = await deps.store.recordAnomaly(anomaly);
        if (outcome === 'created') {
          result.incidentsCreated++;
          deps.logger.info('incident opened', { dedupeKey, score: Number(anomaly.score.toFixed(2)) });
        } else if (outcome === 'linked') {
          result.anomaliesLinked++;
          deps.logger.info('anomaly linked to open incident', { dedupeKey, incidentId });
        }
      }
    }
  }
  result.incidentsResolved += await resolveOpenIncidents(deps.store, to.getTime(), resolveQuietMs);
  return result;
}
