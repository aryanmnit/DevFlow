import type { INestApplication, LoggerService } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { APP_CONFIG } from '../src/config/config.module';
import type { AppConfig } from '../src/config/env';
import { configureApp } from '../src/configure-app';
import { PG_POOL } from '../src/database/database.module';
import { DeadLetterStore } from '../src/dlq/dead-letter-store';
import { Enqueuer } from '../src/queue/enqueuer';
import { Clock } from '../src/webhooks/clock';
import { EventStore } from '../src/webhooks/event-store';
import { InMemoryDeadLetterStore } from './fakes/in-memory-dead-letter-store';
import { InMemoryEnqueuer } from './fakes/in-memory-enqueuer';
import { InMemoryEventStore } from './fakes/in-memory-event-store';

const JWT_SECRET = 'test-jwt-secret-0123456789abcdef-0123456789';
/** An admin dev JWT (no repos claim: every repository). */
const ADMIN_TOKEN = jwt.sign({ sub: 'dlq-test-admin', role: 'admin', exp: Math.floor(Date.now() / 1000) + 3600 }, JWT_SECRET, {
  algorithm: 'HS256',
});
const AUTH = `Bearer ${ADMIN_TOKEN}`;
const NOW = new Date('2024-02-01T12:00:00Z');

const testConfig: AppConfig = {
  port: 0,
  databaseUrl: 'postgres://user:pass@localhost:1/unused',
  webhookSecret: 'test-webhook-secret',
  redisUrl: 'redis://localhost:1',
  queueBackoffDelayMs: 1000,
  jwtSecret: JWT_SECRET,
  webhookRateLimit: 10_000,
  webhookRateWindowMs: 60_000,
  corsOrigins: ['http://localhost:3001'],
  metricsPort: 0,
  metricsHost: '127.0.0.1',
  devTokens: true,
  dashboardUrl: 'http://localhost:3001',
  githubOAuth: null,
};

class FixedClock extends Clock {
  now(): Date {
    return NOW;
  }
}

/** Collects every message Nest or a `Logger` instance emits. */
class CapturingLogger implements LoggerService {
  readonly lines: string[] = [];
  private record(...args: unknown[]): void {
    this.lines.push(args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : String(a))).join(' '));
  }
  log = (...args: unknown[]) => this.record(...args);
  error = (...args: unknown[]) => this.record(...args);
  warn = (...args: unknown[]) => this.record(...args);
  debug = (...args: unknown[]) => this.record(...args);
  verbose = (...args: unknown[]) => this.record(...args);
  fatal = (...args: unknown[]) => this.record(...args);
}

async function createApp(
  store: DeadLetterStore,
  enqueuer: Enqueuer,
  logger?: LoggerService,
): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(APP_CONFIG)
    .useValue(testConfig)
    // No Postgres or Redis connections in unit tests.
    .overrideProvider(PG_POOL)
    .useValue({ end: async () => {} })
    .overrideProvider(EventStore)
    .useValue(new InMemoryEventStore())
    .overrideProvider(DeadLetterStore)
    .useValue(store)
    .overrideProvider(Enqueuer)
    .useValue(enqueuer)
    .overrideProvider(Clock)
    .useValue(new FixedClock())
    .compile();

  const app = moduleRef.createNestApplication({ bodyParser: false });
  app.useLogger(logger ?? false);
  configureApp(app);
  await app.init();
  return app;
}

/** Pass `null` to send no Authorization header. */
function replay(app: INestApplication, id: string, authorization: string | null = AUTH): request.Test {
  const req = request(app.getHttpServer()).post(`/dlq/${id}/replay`);
  return authorization === null ? req : req.set('Authorization', authorization);
}

describe('DlqController (POST /dlq/:id/replay)', () => {
  let store: InMemoryDeadLetterStore;
  let enqueuer: InMemoryEnqueuer;
  let app: INestApplication;

  beforeEach(async () => {
    store = new InMemoryDeadLetterStore();
    store.add({ id: '1', eventId: '10', deliveryId: 'delivery-open' });
    store.add({ id: '2', eventId: '20', deliveryId: 'delivery-done', replayedAt: new Date('2024-01-01T00:00:00Z') });
    store.add({ id: '3', eventId: null, deliveryId: 'delivery-orphan' });
    enqueuer = new InMemoryEnqueuer();
    app = await createApp(store, enqueuer);
  });

  afterEach(async () => {
    await app.close();
  });

  it.each([
    ['a missing Authorization header', null],
    ['a wrong token', 'Bearer wrong-token-of-other-length'],
    ['a wrong token of equal length', `Bearer ${'x'.repeat(ADMIN_TOKEN.length)}`],
    ['the token without the Bearer scheme', ADMIN_TOKEN],
  ])('returns 401 and changes nothing for %s', async (_label, authorization) => {
    const res = await replay(app, '1', authorization);
    expect(res.status).toBe(401);
    expect(store.get('1')?.replayedAt).toBeNull();
    expect(enqueuer.replaceCalls).toEqual([]);
  });

  it('returns 401 before validating the id', async () => {
    const res = await replay(app, 'abc', null);
    expect(res.status).toBe(401);
  });

  it.each(['abc', '0', '-1'])('returns 400 and changes nothing for id %s', async (id) => {
    const res = await replay(app, id);
    expect(res.status).toBe(400);
    expect(store.get('1')?.replayedAt).toBeNull();
    expect(enqueuer.replaceCalls).toEqual([]);
  });

  it('returns 404 for an unknown id', async () => {
    const res = await replay(app, '999');
    expect(res.status).toBe(404);
    expect(enqueuer.replaceCalls).toEqual([]);
  });

  it('returns 409 and keeps replayed_at for an already replayed dead letter', async () => {
    const before = store.get('2')?.replayedAt;
    const res = await replay(app, '2');
    expect(res.status).toBe(409);
    expect(store.get('2')?.replayedAt).toEqual(before);
    expect(enqueuer.replaceCalls).toEqual([]);
  });

  it('returns 409 and changes nothing for a dead letter with a NULL event_id', async () => {
    const res = await replay(app, '3');
    expect(res.status).toBe(409);
    expect(store.get('3')?.replayedAt).toBeNull();
    expect(enqueuer.replaceCalls).toEqual([]);
  });

  it('returns 202, sets replayed_at, and replaces the job for an open dead letter', async () => {
    const res = await replay(app, '1');
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ status: 'replayed', deadLetterId: '1', deliveryId: 'delivery-open' });
    expect(store.get('1')?.replayedAt).toEqual(NOW);
    expect(enqueuer.replaceCalls).toEqual(['delivery-open']);
    expect(enqueuer.jobs.get('delivery-open')).toEqual({ deliveryId: 'delivery-open' });

    // A second replay of the same dead letter is now a conflict.
    const again = await replay(app, '1');
    expect(again.status).toBe(409);
    expect(enqueuer.replaceCalls).toEqual(['delivery-open']);
  });

  it('returns 503 and leaves the dead letter open when the enqueuer fails', async () => {
    const redisUrl = 'redis://user:pass@host:6379';
    enqueuer.failWith = new Error(`connect ECONNREFUSED ${redisUrl}`);
    const res = await replay(app, '1');
    expect(res.status).toBe(503);
    expect(res.text).not.toContain(redisUrl);
    expect(enqueuer.replaceCalls).toEqual(['delivery-open']);
    expect(store.get('1')?.replayedAt).toBeNull();
  });

  it('returns 409 and leaves the dead letter open when the job is still queued', async () => {
    enqueuer.replaceResult = { status: 'busy', state: 'active' };
    const res = await replay(app, '1');
    expect(res.status).toBe(409);
    expect(enqueuer.replaceCalls).toEqual(['delivery-open']);
    expect(store.get('1')?.replayedAt).toBeNull();
  });
});

describe('DlqController logging', () => {
  it('never logs the admin token or the Authorization header value', async () => {
    const logger = new CapturingLogger();
    const stdout = jest.spyOn(process.stdout, 'write');
    const stderr = jest.spyOn(process.stderr, 'write');
    const store = new InMemoryDeadLetterStore();
    store.add({ id: '1', eventId: '10', deliveryId: 'delivery-open' });
    store.add({ id: '2', eventId: '20', deliveryId: 'delivery-busy' });
    const enqueuer = new InMemoryEnqueuer();
    const app = await createApp(store, enqueuer, logger);
    const wrongHeader = 'Bearer attacker-guess-91f0';
    try {
      expect((await replay(app, '1', wrongHeader)).status).toBe(401);
      expect((await replay(app, 'abc')).status).toBe(400);
      expect((await replay(app, '999')).status).toBe(404);
      expect((await replay(app, '1')).status).toBe(202);
      enqueuer.replaceResult = { status: 'busy', state: 'waiting' };
      expect((await replay(app, '2')).status).toBe(409);
      enqueuer.replaceResult = { status: 'queued' };
      enqueuer.failWith = new Error('connect ECONNREFUSED');
      store.add({ id: '3', eventId: '30', deliveryId: 'delivery-down' });
      expect((await replay(app, '3')).status).toBe(503);

      const captured = [
        ...logger.lines,
        ...stdout.mock.calls.map((c) => String(c[0])),
        ...stderr.mock.calls.map((c) => String(c[0])),
      ].join('\n');

      // The controller did log, so the checks below are meaningful.
      expect(captured).toContain('outcome=replayed dead_letter=1 status=202');
      expect(captured).toContain('outcome=invalid_id');
      expect(captured).toContain('outcome=not_found dead_letter=999 status=404');
      expect(captured).toContain('outcome=conflict dead_letter=2 status=409');
      expect(captured).toContain('outcome=unavailable dead_letter=3 status=503');

      for (const forbidden of [ADMIN_TOKEN, AUTH, wrongHeader, 'attacker-guess-91f0']) {
        expect(captured).not.toContain(forbidden);
      }
    } finally {
      await app.close();
      stdout.mockRestore();
      stderr.mockRestore();
    }
  });
});
