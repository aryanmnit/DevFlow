import type { DetectRequest, DetectResult } from '@devflow/detector';
import type { CorrelationResult, IncidentRef } from '../correlation/engine';
import type { Logger } from '../logger';
import type { UpdateNotifier } from '../updates';
import type { IncidentStore } from './incident-store';
import { resolveOpenIncidents } from './resolver';

/** Metric names as stored in metrics.name. */
export const DETECTION_METRICS = ['error_rate', 'latency_p95_ms'] as const;

export interface DetectorPort {
  detectAnomalies(req: DetectRequest): Promise<DetectResult>;
}

/** Runs the correlation engine for a newly created incident. */
export interface IncidentCorrelator {
  correlate(incident: IncidentRef): Promise<CorrelationResult>;
}

/** Runs the AI copilot for an incident whose suspects were just stored. */
export interface IncidentSummarizer {
  summarize(incidentId: string): Promise<{ outcome: string }>;
}

export interface ScanDeps {
  detector: DetectorPort;
  store: IncidentStore;
  logger: Logger;
  /** Optional; when set, every created incident is correlated right away. */
  correlator?: IncidentCorrelator;
  /** Optional; when set, runs after the correlator stores suspects for a new incident. */
  copilot?: IncidentSummarizer;
  /** Optional; told about every incident, suspects and summary change (dashboard live updates). */
  notifier?: UpdateNotifier;
}

export interface ScanResult {
  series: number;
  failedSeries: number;
  points: number;
  anomalies: number;
  incidentsCreated: number;
  anomaliesLinked: number;
  incidentsResolved: number;
  incidentsCorrelated: number;
  correlationFailures: number;
  /** Summaries stored (validated or not). */
  incidentsSummarized: number;
  /** Copilot runs that stored nothing (provider error, unusable response) or threw. */
  summaryFailures: number;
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
  deps: ScanDeps,
  from: Date,
  to: Date,
  resolveQuietMs: number,
): Promise<ScanResult> {
  const onResolved = (id: string) => deps.notifier?.notify('incident', id);
  const result: ScanResult = { series: 0, failedSeries: 0, points: 0, anomalies: 0, incidentsCreated: 0, anomaliesLinked: 0, incidentsResolved: 0, incidentsCorrelated: 0, correlationFailures: 0, incidentsSummarized: 0, summaryFailures: 0 };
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
        }, onResolved);
        const { outcome, dedupeKey, incidentId } = await deps.store.recordAnomaly(anomaly);
        if (outcome === 'created') {
          result.incidentsCreated++;
          deps.logger.info('incident opened', { dedupeKey, score: Number(anomaly.score.toFixed(2)) });
          if (incidentId !== null) deps.notifier?.notify('incident', incidentId);
          if (deps.correlator && incidentId !== null) {
            try {
              const c = await deps.correlator.correlate({ id: incidentId, serviceId, metric, onsetAt: anomaly.onsetAt });
              result.incidentsCorrelated++;
              if (c.written) deps.notifier?.notify('suspects', incidentId);
              deps.logger.info('incident correlated', {
                incidentId,
                answer: c.answer,
                suspects: c.suspects.length,
                topEventId: c.suspects[0]?.eventId,
                topScore: c.suspects[0] ? Number(c.suspects[0].score.toFixed(3)) : null,
              });
              if (deps.copilot && c.written) {
                try {
                  const s = await deps.copilot.summarize(incidentId);
                  if (s.outcome === 'validated' || s.outcome === 'unverified') {
                    result.incidentsSummarized++;
                    deps.notifier?.notify('summary', incidentId);
                  }
                  else result.summaryFailures++;
                } catch (err) {
                  result.summaryFailures++;
                  deps.logger.error('copilot run failed', { incidentId, ...errorFields(err) });
                }
              }
            } catch (err) {
              result.correlationFailures++;
              deps.logger.error('correlation failed', { incidentId, ...errorFields(err) });
            }
          }
        } else if (outcome === 'linked') {
          result.anomaliesLinked++;
          deps.logger.info('anomaly linked to open incident', { dedupeKey, incidentId });
          if (incidentId !== null) deps.notifier?.notify('incident', incidentId);
        }
      }
    }
  }
  result.incidentsResolved += await resolveOpenIncidents(deps.store, to.getTime(), resolveQuietMs, undefined, onResolved);
  return result;
}
