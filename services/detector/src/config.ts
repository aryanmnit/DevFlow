import { DEFAULT_OPTIONS, type DetectOptions } from './detect';

export interface DetectorConfig {
  databaseUrl: string;
  host: string;
  port: number;
  options: DetectOptions;
}

/** Messages name the variable but never include its value. */
export class ConfigError extends Error {
  constructor(variable: string, reason: string) {
    super(`Invalid configuration: environment variable ${variable} ${reason}`);
    this.name = 'ConfigError';
  }
}

function num(env: NodeJS.ProcessEnv, name: string, fallback: number, check: (n: number) => boolean, reason: string): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw.trim());
  if (!Number.isFinite(value) || !check(value)) throw new ConfigError(name, reason);
  return value;
}

const posInt = (n: number) => Number.isSafeInteger(n) && n >= 1;
const nonNegInt = (n: number) => Number.isSafeInteger(n) && n >= 0;

export function loadDetectOptions(env: NodeJS.ProcessEnv): DetectOptions {
  const d = DEFAULT_OPTIONS;
  return {
    ...d,
    windowMs: num(env, 'DETECTOR_WINDOW_MS', d.windowMs, posInt, 'must be a positive integer'),
    minWindowPoints: num(env, 'DETECTOR_MIN_WINDOW_POINTS', d.minWindowPoints, posInt, 'must be a positive integer'),
    threshold: num(env, 'DETECTOR_THRESHOLD', d.threshold, (n) => n > 0, 'must be a positive number'),
    minConsecutive: num(env, 'DETECTOR_MIN_CONSECUTIVE', d.minConsecutive, posInt, 'must be a positive integer'),
    mergeGapPoints: num(env, 'DETECTOR_MERGE_GAP_POINTS', d.mergeGapPoints, nonNegInt, 'must be a non-negative integer'),
    madFloorRatio: num(env, 'DETECTOR_MAD_FLOOR_RATIO', d.madFloorRatio, (n) => n >= 0, 'must be a non-negative number'),
    madFloorAbs: num(env, 'DETECTOR_MAD_FLOOR_ABS', d.madFloorAbs, (n) => n > 0, 'must be a positive number'),
  };
}

export function loadDetectorConfig(env: NodeJS.ProcessEnv): DetectorConfig {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl || databaseUrl.trim() === '') throw new ConfigError('DATABASE_URL', 'is missing or empty');
  const host = env.DETECTOR_HOST?.trim() || '127.0.0.1';
  const port = num(env, 'DETECTOR_PORT', 50051, (n) => posInt(n) && n <= 65535, 'must be a port number');
  return { databaseUrl, host, port, options: loadDetectOptions(env) };
}
