export interface AppConfig {
  port: number;
  databaseUrl: string;
  webhookSecret: string;
  redisUrl: string; // REDIS_URL, required
  dlqAdminToken: string; // DLQ_ADMIN_TOKEN, required
  queueBackoffDelayMs: number; // QUEUE_BACKOFF_DELAY_MS, positive integer, default 1000
  jwtSecret: string; // JWT_SECRET, required, at least 32 characters (HS256)
  webhookRateLimit: number; // WEBHOOK_RATE_LIMIT, requests per window per client IP, default 300
  webhookRateWindowMs: number; // WEBHOOK_RATE_WINDOW_MS, positive integer, default 60000
  corsOrigins: string[]; // CORS_ORIGIN, comma-separated, default http://localhost:3001
  metricsPort: number; // METRICS_PORT, Prometheus listener, default 9464, 0 disables
  metricsHost: string; // METRICS_HOST, default 127.0.0.1
}

export const DEFAULT_PORT = 3000;
export const DEFAULT_QUEUE_BACKOFF_DELAY_MS = 1000;
export const DEFAULT_WEBHOOK_RATE_LIMIT = 300;
export const DEFAULT_WEBHOOK_RATE_WINDOW_MS = 60_000;
export const DEFAULT_CORS_ORIGIN = 'http://localhost:3001';
export const DEFAULT_METRICS_PORT = 9464;
export const DEFAULT_METRICS_HOST = '127.0.0.1';
export const MIN_JWT_SECRET_LENGTH = 32;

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
  }
}

function requireNonEmpty(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (value === undefined || value.trim() === '') {
    throw new ConfigError(name, 'is missing or empty');
  }
  return value;
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_PORT;
  }
  const trimmed = raw.trim();
  const port = Number(trimmed);
  if (!/^\d+$/.test(trimmed) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConfigError('PORT', 'must be an integer between 1 and 65535');
  }
  return port;
}

function parsePositiveInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const trimmed = raw.trim();
  const value = Number(trimmed);
  if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(value) || value < 1) {
    throw new ConfigError(name, 'must be a positive integer');
  }
  return value;
}

export function loadConfig(env: NodeJS.ProcessEnv): AppConfig {
  const webhookSecret = requireNonEmpty(env, 'GITHUB_WEBHOOK_SECRET');
  const databaseUrl = requireNonEmpty(env, 'DATABASE_URL');
  const redisUrl = requireNonEmpty(env, 'REDIS_URL');
  const dlqAdminToken = requireNonEmpty(env, 'DLQ_ADMIN_TOKEN');
  const port = parsePort(env.PORT);
  const queueBackoffDelayMs = parsePositiveInt(
    env,
    'QUEUE_BACKOFF_DELAY_MS',
    DEFAULT_QUEUE_BACKOFF_DELAY_MS,
  );
  const jwtSecret = requireNonEmpty(env, 'JWT_SECRET');
  if (jwtSecret.length < MIN_JWT_SECRET_LENGTH) {
    throw new ConfigError('JWT_SECRET', `must be at least ${MIN_JWT_SECRET_LENGTH} characters`);
  }
  const webhookRateLimit = parsePositiveInt(env, 'WEBHOOK_RATE_LIMIT', DEFAULT_WEBHOOK_RATE_LIMIT);
  const webhookRateWindowMs = parsePositiveInt(
    env,
    'WEBHOOK_RATE_WINDOW_MS',
    DEFAULT_WEBHOOK_RATE_WINDOW_MS,
  );
  const corsOrigins = (env.CORS_ORIGIN?.trim() || DEFAULT_CORS_ORIGIN)
    .split(',')
    .map((o) => o.trim())
    .filter((o) => o.length > 0);
  const metricsRaw = env.METRICS_PORT?.trim() ?? '';
  const metricsPort = metricsRaw === '' ? DEFAULT_METRICS_PORT : Number(metricsRaw);
  if (!/^\d+$/.test(metricsRaw || '0') || metricsPort > 65535) {
    throw new ConfigError('METRICS_PORT', 'must be an integer between 0 and 65535');
  }
  const metricsHost = env.METRICS_HOST?.trim() || DEFAULT_METRICS_HOST;
  return {
    port,
    databaseUrl,
    webhookSecret,
    redisUrl,
    dlqAdminToken,
    queueBackoffDelayMs,
    jwtSecret,
    webhookRateLimit,
    webhookRateWindowMs,
    corsOrigins,
    metricsPort,
    metricsHost,
  };
}
