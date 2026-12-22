export interface WorkerConfig {
  databaseUrl: string; // DATABASE_URL, required
  redisUrl: string; // REDIS_URL, required
  concurrency: number; // WORKER_CONCURRENCY, positive integer, default 1
  lockDurationMs: number; // WORKER_LOCK_DURATION_MS, positive integer, default 30000; also stalledInterval
  postWriteDelayMs: number; // WORKER_POST_WRITE_DELAY_MS, non-negative integer, default 0; test-only
  /**
   * WORKER_DB_TIMEOUT_MS, non-negative integer, default 0 (no timeout, pg's default).
   * When positive, used as the pg connect and client-side query timeout so an
   * unresponsive database fails the Attempt as a Retryable_Error instead of hanging.
   */
  dbTimeoutMs: number;
  metricsPort: number; // METRICS_PORT, Prometheus listener, default 9465, 0 disables
  metricsHost: string; // METRICS_HOST, default 127.0.0.1
}

export const DEFAULT_CONCURRENCY = 1;
export const DEFAULT_LOCK_DURATION_MS = 30000;
export const DEFAULT_POST_WRITE_DELAY_MS = 0;
export const DEFAULT_DB_TIMEOUT_MS = 0;
export const DEFAULT_METRICS_PORT = 9465;
export const DEFAULT_METRICS_HOST = '127.0.0.1';

/**
 * Raised when required configuration is missing or invalid.
 * Messages name the offending variable but never include any env values.
 */
export class ConfigError extends Error {
  constructor(
    public readonly variable: string,
    reason: string,
  ) {
    super(`Invalid configuration: environment variable ${variable} ${reason}`);
    this.name = 'ConfigError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export function requireNonEmpty(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (value === undefined || value.trim() === '') {
    throw new ConfigError(name, 'is missing or empty');
  }
  return value;
}

export function parseInteger(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min: 0 | 1,
): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const trimmed = raw.trim();
  const value = Number(trimmed);
  if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(value) || value < min) {
    throw new ConfigError(
      name,
      min === 1 ? 'must be a positive integer' : 'must be a non-negative integer',
    );
  }
  return value;
}

export function loadWorkerConfig(env: NodeJS.ProcessEnv): WorkerConfig {
  const databaseUrl = requireNonEmpty(env, 'DATABASE_URL');
  const redisUrl = requireNonEmpty(env, 'REDIS_URL');
  const concurrency = parseInteger(env, 'WORKER_CONCURRENCY', DEFAULT_CONCURRENCY, 1);
  const lockDurationMs = parseInteger(
    env,
    'WORKER_LOCK_DURATION_MS',
    DEFAULT_LOCK_DURATION_MS,
    1,
  );
  const postWriteDelayMs = parseInteger(
    env,
    'WORKER_POST_WRITE_DELAY_MS',
    DEFAULT_POST_WRITE_DELAY_MS,
    0,
  );
  const dbTimeoutMs = parseInteger(env, 'WORKER_DB_TIMEOUT_MS', DEFAULT_DB_TIMEOUT_MS, 0);
  const metricsPort = parseInteger(env, 'METRICS_PORT', DEFAULT_METRICS_PORT, 0);
  if (metricsPort > 65535) throw new ConfigError('METRICS_PORT', 'must be an integer between 0 and 65535');
  const metricsHost = env.METRICS_HOST?.trim() || DEFAULT_METRICS_HOST;
  return { databaseUrl, redisUrl, concurrency, lockDurationMs, postWriteDelayMs, dbTimeoutMs, metricsPort, metricsHost };
}
