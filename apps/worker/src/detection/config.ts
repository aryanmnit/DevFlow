import { parseInteger, requireNonEmpty } from '../config';

export interface DetectionConfig {
  databaseUrl: string; // DATABASE_URL, required
  detectorUrl: string; // DETECTOR_URL, default 127.0.0.1:50051
  scanIntervalMs: number; // DETECTOR_SCAN_INTERVAL_MS, default 30000; 0 disables the scheduler
  /** DETECTOR_SCAN_LOOKBACK_MS, default 3600000. Each scan evaluates [now - lookback, now]. */
  scanLookbackMs: number;
  /** DETECTOR_TIMEOUT_MS, default 30000. Deadline for one gRPC call. */
  detectorTimeoutMs: number;
  /** INCIDENT_RESOLVE_QUIET_MS, default 300000. Time within baseline before auto-resolution. */
  resolveQuietMs: number;
}

export const DEFAULT_DETECTOR_URL = '127.0.0.1:50051';
export const DEFAULT_SCAN_INTERVAL_MS = 30_000;
export const DEFAULT_SCAN_LOOKBACK_MS = 60 * 60_000;
export const DEFAULT_DETECTOR_TIMEOUT_MS = 30_000;
export const DEFAULT_RESOLVE_QUIET_MS = 5 * 60_000;

export function loadDetectionConfig(env: NodeJS.ProcessEnv): DetectionConfig {
  return {
    databaseUrl: requireNonEmpty(env, 'DATABASE_URL'),
    detectorUrl: env.DETECTOR_URL?.trim() || DEFAULT_DETECTOR_URL,
    scanIntervalMs: parseInteger(env, 'DETECTOR_SCAN_INTERVAL_MS', DEFAULT_SCAN_INTERVAL_MS, 0),
    scanLookbackMs: parseInteger(env, 'DETECTOR_SCAN_LOOKBACK_MS', DEFAULT_SCAN_LOOKBACK_MS, 1),
    detectorTimeoutMs: parseInteger(env, 'DETECTOR_TIMEOUT_MS', DEFAULT_DETECTOR_TIMEOUT_MS, 1),
    resolveQuietMs: parseInteger(env, 'INCIDENT_RESOLVE_QUIET_MS', DEFAULT_RESOLVE_QUIET_MS, 1),
  };
}
