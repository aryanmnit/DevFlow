export interface AppConfig {
  port: number;
  databaseUrl: string;
  webhookSecret: string;
}

export const DEFAULT_PORT = 3000;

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

export function loadConfig(env: NodeJS.ProcessEnv): AppConfig {
  const webhookSecret = requireNonEmpty(env, 'GITHUB_WEBHOOK_SECRET');
  const databaseUrl = requireNonEmpty(env, 'DATABASE_URL');
  const port = parsePort(env.PORT);
  return { port, databaseUrl, webhookSecret };
}
