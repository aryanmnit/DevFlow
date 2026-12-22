import {
  ConfigError,
  DEFAULT_PORT,
  DEFAULT_QUEUE_BACKOFF_DELAY_MS,
  loadConfig,
} from '../src/config/env';

const SECRET = 'super-secret-value-123';
const DB_URL = 'postgres://devflow:hunter2@localhost:5432/devflow';
const REDIS_URL = 'redis://:redis-pass-456@localhost:6379';
const JWT_SECRET = 'jwt-secret-value-0123456789abcdef0123';

/** A complete valid env; individual tests override or delete fields. */
function validEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    GITHUB_WEBHOOK_SECRET: SECRET,
    DATABASE_URL: DB_URL,
    REDIS_URL,
    JWT_SECRET,
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  return env;
}

const ALL_VALUES = [SECRET, DB_URL, REDIS_URL, JWT_SECRET];

function captureError(fn: () => unknown): ConfigError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigError);
    return err as ConfigError;
  }
  throw new Error('expected loadConfig to throw');
}

function expectNoValues(message: string, values: string[]): void {
  for (const v of values) {
    expect(message).not.toContain(v);
  }
}

describe('loadConfig', () => {
  it('throws naming GITHUB_WEBHOOK_SECRET when it is missing', () => {
    const err = captureError(() => loadConfig({ DATABASE_URL: DB_URL, PORT: '4000' }));
    expect(err.message).toContain('GITHUB_WEBHOOK_SECRET');
    expect(err.variable).toBe('GITHUB_WEBHOOK_SECRET');
    expectNoValues(err.message, [DB_URL, '4000']);
  });

  it('throws naming GITHUB_WEBHOOK_SECRET when it is empty', () => {
    const err = captureError(() => loadConfig({ GITHUB_WEBHOOK_SECRET: '', DATABASE_URL: DB_URL }));
    expect(err.message).toContain('GITHUB_WEBHOOK_SECRET');
    expectNoValues(err.message, [DB_URL]);
  });

  it('throws naming DATABASE_URL when it is missing', () => {
    const err = captureError(() => loadConfig({ GITHUB_WEBHOOK_SECRET: SECRET }));
    expect(err.message).toContain('DATABASE_URL');
    expect(err.variable).toBe('DATABASE_URL');
    expectNoValues(err.message, [SECRET]);
  });

  it('throws naming DATABASE_URL when it is empty', () => {
    const err = captureError(() => loadConfig({ GITHUB_WEBHOOK_SECRET: SECRET, DATABASE_URL: '' }));
    expect(err.message).toContain('DATABASE_URL');
    expectNoValues(err.message, [SECRET]);
  });

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['whitespace', '   '],
  ])('throws naming REDIS_URL when it is %s', (_label, value) => {
    const err = captureError(() => loadConfig(validEnv({ REDIS_URL: value })));
    expect(err.variable).toBe('REDIS_URL');
    expect(err.message).toContain('REDIS_URL');
    expectNoValues(err.message, ALL_VALUES);
  });

  it('no longer needs DLQ_ADMIN_TOKEN', () => {
    expect(() => loadConfig(validEnv())).not.toThrow();
  });

  it('reads AUTH_DEV_TOKENS and DASHBOARD_URL', () => {
    expect(loadConfig(validEnv()).devTokens).toBe(true);
    expect(loadConfig(validEnv({ AUTH_DEV_TOKENS: 'false' })).devTokens).toBe(false);
    expect(captureError(() => loadConfig(validEnv({ AUTH_DEV_TOKENS: 'yes' }))).variable).toBe('AUTH_DEV_TOKENS');
    expect(loadConfig(validEnv({ CORS_ORIGIN: 'https://dash.example' })).dashboardUrl).toBe('https://dash.example');
    expect(loadConfig(validEnv({ DASHBOARD_URL: 'https://d.example/' })).dashboardUrl).toBe('https://d.example');
    for (const bad of ['javascript:alert(1)', 'not a url', 'https://user:pw@d.example']) {
      expect(captureError(() => loadConfig(validEnv({ DASHBOARD_URL: bad }))).variable).toBe('DASHBOARD_URL');
    }
  });

  describe('GitHub OAuth', () => {
    const CLIENT_SECRET = 'oauth-client-secret-value-555';
    const oauthEnv = (o: Record<string, string | undefined> = {}) =>
      validEnv({ GITHUB_OAUTH_CLIENT_ID: 'Iv1.abc', GITHUB_OAUTH_CLIENT_SECRET: CLIENT_SECRET, ...o });

    it('is off when neither client id nor secret is set', () => {
      expect(loadConfig(validEnv()).githubOAuth).toBeNull();
    });

    it('reads the client, callback, scopes and admin ids', () => {
      const cfg = loadConfig(oauthEnv({ PORT: '4000', GITHUB_ADMIN_IDS: '12, 34', GITHUB_OAUTH_SCOPES: 'read:user,repo' }));
      expect(cfg.githubOAuth).toEqual({
        clientId: 'Iv1.abc',
        clientSecret: CLIENT_SECRET,
        callbackUrl: 'http://localhost:4000/auth/github/callback',
        scopes: 'read:user repo',
        adminIds: new Set([12, 34]),
      });
      expect(loadConfig(oauthEnv()).githubOAuth?.scopes).toBe('read:user');
    });

    it.each([
      ['GITHUB_OAUTH_CLIENT_SECRET', { GITHUB_OAUTH_CLIENT_SECRET: '' }],
      ['GITHUB_OAUTH_CLIENT_ID', { GITHUB_OAUTH_CLIENT_ID: '' }],
      ['GITHUB_ADMIN_IDS', { GITHUB_ADMIN_IDS: 'octocat' }],
      ['GITHUB_OAUTH_CALLBACK_URL', { GITHUB_OAUTH_CALLBACK_URL: 'ftp://x' }],
      ['GITHUB_OAUTH_SCOPES', { GITHUB_OAUTH_SCOPES: 'repo;rm' }],
    ])('rejects an invalid %s without echoing values', (name, override) => {
      const err = captureError(() => loadConfig(oauthEnv(override)));
      expect(err.variable).toBe(name);
      expectNoValues(err.message, [...ALL_VALUES, CLIENT_SECRET]);
    });
  });

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['shorter than 32 characters', 'short-secret'],
  ])('throws naming JWT_SECRET when it is %s', (_label, value) => {
    const err = captureError(() => loadConfig(validEnv({ JWT_SECRET: value })));
    expect(err.variable).toBe('JWT_SECRET');
    expectNoValues(err.message, [...ALL_VALUES, 'short-secret']);
  });

  it('reads the webhook rate limit and CORS origins', () => {
    const cfg = loadConfig(
      validEnv({ WEBHOOK_RATE_LIMIT: '5', WEBHOOK_RATE_WINDOW_MS: '1000', CORS_ORIGIN: 'http://a, http://b' }),
    );
    expect(cfg.webhookRateLimit).toBe(5);
    expect(cfg.webhookRateWindowMs).toBe(1000);
    expect(cfg.corsOrigins).toEqual(['http://a', 'http://b']);
  });

  it('throws naming PORT without echoing the value when PORT is invalid', () => {
    const err = captureError(() => loadConfig(validEnv({ PORT: 'not-a-port' })));
    expect(err.message).toContain('PORT');
    expectNoValues(err.message, [...ALL_VALUES, 'not-a-port']);
  });

  it.each(['abc', '0', '-5', '1.5', '10ms'])(
    'rejects QUEUE_BACKOFF_DELAY_MS=%p without echoing the value',
    (value) => {
      const err = captureError(() => loadConfig(validEnv({ QUEUE_BACKOFF_DELAY_MS: value })));
      expect(err.variable).toBe('QUEUE_BACKOFF_DELAY_MS');
      expect(err.message).toContain('QUEUE_BACKOFF_DELAY_MS');
      expectNoValues(err.message, [...ALL_VALUES, value]);
    },
  );

  it('defaults QUEUE_BACKOFF_DELAY_MS to 1000 when unset or empty', () => {
    expect(DEFAULT_QUEUE_BACKOFF_DELAY_MS).toBe(1000);
    expect(loadConfig(validEnv()).queueBackoffDelayMs).toBe(1000);
    expect(loadConfig(validEnv({ QUEUE_BACKOFF_DELAY_MS: '' })).queueBackoffDelayMs).toBe(1000);
  });

  it('reads QUEUE_BACKOFF_DELAY_MS when set', () => {
    expect(loadConfig(validEnv({ QUEUE_BACKOFF_DELAY_MS: '200' })).queueBackoffDelayMs).toBe(200);
  });

  it('returns config for a valid env', () => {
    expect(loadConfig(validEnv({ PORT: '4000', QUEUE_BACKOFF_DELAY_MS: '250' }))).toEqual({
      port: 4000,
      databaseUrl: DB_URL,
      webhookSecret: SECRET,
      redisUrl: REDIS_URL,
      queueBackoffDelayMs: 250,
      jwtSecret: JWT_SECRET,
      webhookRateLimit: 300,
      webhookRateWindowMs: 60000,
      corsOrigins: ['http://localhost:3001'],
      metricsPort: 9464,
      metricsHost: '127.0.0.1',
      devTokens: true,
      dashboardUrl: 'http://localhost:3001',
      githubOAuth: null,
    });
  });

  it('reads METRICS_PORT (0 disables) and rejects invalid values', () => {
    expect(loadConfig(validEnv({ METRICS_PORT: '0' })).metricsPort).toBe(0);
    expect(loadConfig(validEnv({ METRICS_PORT: '9100', METRICS_HOST: '0.0.0.0' }))).toMatchObject({ metricsPort: 9100, metricsHost: '0.0.0.0' });
    for (const v of ['-1', 'abc', '70000']) {
      expect(captureError(() => loadConfig(validEnv({ METRICS_PORT: v }))).variable).toBe('METRICS_PORT');
    }
  });

  it('defaults port to 3000 when PORT is unset', () => {
    expect(loadConfig(validEnv()).port).toBe(DEFAULT_PORT);
    expect(DEFAULT_PORT).toBe(3000);
  });
});
