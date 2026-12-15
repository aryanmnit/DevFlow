import { ConfigError, DEFAULT_PORT, loadConfig } from '../src/config/env';

const SECRET = 'super-secret-value-123';
const DB_URL = 'postgres://devflow:hunter2@localhost:5432/devflow';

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

  it('throws naming PORT without echoing the value when PORT is invalid', () => {
    const err = captureError(() =>
      loadConfig({ GITHUB_WEBHOOK_SECRET: SECRET, DATABASE_URL: DB_URL, PORT: 'not-a-port' }),
    );
    expect(err.message).toContain('PORT');
    expectNoValues(err.message, [SECRET, DB_URL, 'not-a-port']);
  });

  it('returns config for a valid env', () => {
    expect(
      loadConfig({ GITHUB_WEBHOOK_SECRET: SECRET, DATABASE_URL: DB_URL, PORT: '4000' }),
    ).toEqual({ port: 4000, databaseUrl: DB_URL, webhookSecret: SECRET });
  });

  it('defaults port to 3000 when PORT is unset', () => {
    expect(loadConfig({ GITHUB_WEBHOOK_SECRET: SECRET, DATABASE_URL: DB_URL }).port).toBe(
      DEFAULT_PORT,
    );
    expect(DEFAULT_PORT).toBe(3000);
  });
});
