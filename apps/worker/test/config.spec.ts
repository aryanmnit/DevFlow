import {
  ConfigError,
  DEFAULT_CONCURRENCY,
  DEFAULT_DB_TIMEOUT_MS,
  DEFAULT_LOCK_DURATION_MS,
  DEFAULT_POST_WRITE_DELAY_MS,
  loadWorkerConfig,
} from '../src/config';

const DB_URL = 'postgres://devflow:hunter2@localhost:5432/devflow';
const REDIS_URL = 'redis://:redis-pass-456@localhost:6379';
const ALL_VALUES = [DB_URL, REDIS_URL, 'hunter2', 'redis-pass-456'];

/** A complete valid env; individual tests override or delete fields. */
function validEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { DATABASE_URL: DB_URL, REDIS_URL };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  return env;
}

function captureError(fn: () => unknown): ConfigError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigError);
    return err as ConfigError;
  }
  throw new Error('expected loadWorkerConfig to throw');
}

function expectNoValues(message: string, values: string[]): void {
  for (const v of values) {
    expect(message).not.toContain(v);
  }
}

describe('loadWorkerConfig', () => {
  it.each(['DATABASE_URL', 'REDIS_URL'])('throws naming %s when it is missing, empty, or blank', (name) => {
    for (const value of [undefined, '', '   ']) {
      const err = captureError(() => loadWorkerConfig(validEnv({ [name]: value })));
      expect(err.variable).toBe(name);
      expect(err.message).toContain(name);
      expect(err.name).toBe('ConfigError');
      expectNoValues(err.message, ALL_VALUES);
    }
  });

  it('applies defaults when optional variables are unset or empty', () => {
    expect(DEFAULT_CONCURRENCY).toBe(1);
    expect(DEFAULT_LOCK_DURATION_MS).toBe(30000);
    expect(DEFAULT_POST_WRITE_DELAY_MS).toBe(0);
    expect(DEFAULT_DB_TIMEOUT_MS).toBe(0);
    const expected = {
      databaseUrl: DB_URL,
      redisUrl: REDIS_URL,
      concurrency: 1,
      lockDurationMs: 30000,
      postWriteDelayMs: 0,
      dbTimeoutMs: 0,
      metricsPort: 9465,
      metricsHost: '127.0.0.1',
    };
    expect(loadWorkerConfig(validEnv())).toEqual(expected);
    expect(
      loadWorkerConfig(
        validEnv({
          WORKER_CONCURRENCY: '',
          WORKER_LOCK_DURATION_MS: ' ',
          WORKER_POST_WRITE_DELAY_MS: '',
          WORKER_DB_TIMEOUT_MS: '',
        }),
      ),
    ).toEqual(expected);
  });

  it('reads optional variables when set', () => {
    expect(
      loadWorkerConfig(
        validEnv({
          WORKER_CONCURRENCY: '4',
          WORKER_LOCK_DURATION_MS: '2000',
          WORKER_POST_WRITE_DELAY_MS: '3000',
          WORKER_DB_TIMEOUT_MS: '1500',
        }),
      ),
    ).toEqual({
      databaseUrl: DB_URL,
      redisUrl: REDIS_URL,
      concurrency: 4,
      lockDurationMs: 2000,
      postWriteDelayMs: 3000,
      dbTimeoutMs: 1500,
      metricsPort: 9465,
      metricsHost: '127.0.0.1',
    });
  });

  it('reads METRICS_PORT (0 disables) and rejects out-of-range values', () => {
    const base = { DATABASE_URL: DB_URL, REDIS_URL };
    expect(loadWorkerConfig({ ...base, METRICS_PORT: '0' }).metricsPort).toBe(0);
    expect(loadWorkerConfig({ ...base, METRICS_PORT: '9100', METRICS_HOST: '0.0.0.0' })).toMatchObject({ metricsPort: 9100, metricsHost: '0.0.0.0' });
    for (const v of ['-1', 'x', '70000']) expect(() => loadWorkerConfig({ ...base, METRICS_PORT: v })).toThrow('METRICS_PORT');
  });

  it('accepts WORKER_POST_WRITE_DELAY_MS=0', () => {
    expect(loadWorkerConfig(validEnv({ WORKER_POST_WRITE_DELAY_MS: '0' })).postWriteDelayMs).toBe(0);
  });

  it.each([
    ['WORKER_CONCURRENCY', 'abc'],
    ['WORKER_CONCURRENCY', '0'],
    ['WORKER_CONCURRENCY', '-2'],
    ['WORKER_CONCURRENCY', '1.5'],
    ['WORKER_CONCURRENCY', '99999999999999999999'],
    ['WORKER_LOCK_DURATION_MS', '0'],
    ['WORKER_LOCK_DURATION_MS', '30s'],
    ['WORKER_POST_WRITE_DELAY_MS', '-1'],
    ['WORKER_POST_WRITE_DELAY_MS', 'soon'],
    ['WORKER_DB_TIMEOUT_MS', '-5'],
    ['WORKER_DB_TIMEOUT_MS', '1s'],
  ])('rejects %s=%p without echoing the value', (name, value) => {
    const err = captureError(() => loadWorkerConfig(validEnv({ [name]: value })));
    expect(err.variable).toBe(name);
    expect(err.message).toContain(name);
    expectNoValues(err.message, [...ALL_VALUES, value]);
  });
});
