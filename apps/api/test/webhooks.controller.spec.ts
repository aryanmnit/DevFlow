import type { INestApplication, LoggerService } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { APP_CONFIG } from '../src/config/config.module';
import type { AppConfig } from '../src/config/env';
import { configureApp, WEBHOOK_PATH } from '../src/configure-app';
import { PG_POOL } from '../src/database/database.module';
import { Clock } from '../src/webhooks/clock';
import { EventStore, type InsertResult } from '../src/webhooks/event-store';
import { computeSignature } from '../src/webhooks/signature';
import { Enqueuer } from '../src/queue/enqueuer';
import { InMemoryEnqueuer } from './fakes/in-memory-enqueuer';
import { InMemoryEventStore } from './fakes/in-memory-event-store';

const SECRET = 'test-webhook-secret-7f3a9c';
const RECEIVED_AT = new Date('2024-01-01T00:00:00Z');

const testConfig: AppConfig = {
  port: 0,
  databaseUrl: 'postgres://user:pass@localhost:1/unused',
  webhookSecret: SECRET,
  redisUrl: 'redis://localhost:1',
  queueBackoffDelayMs: 1000,
  jwtSecret: 'test-jwt-secret-0123456789abcdef-0123456789',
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
    return RECEIVED_AT;
  }
}

class ConnectionRefusedStore extends EventStore {
  insert(): Promise<InsertResult> {
    const err = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), {
      code: 'ECONNREFUSED',
    });
    return Promise.reject(err);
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
  store: EventStore,
  logger?: LoggerService,
  enqueuer: Enqueuer = new InMemoryEnqueuer(),
): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(APP_CONFIG)
    .useValue(testConfig)
    .overrideProvider(PG_POOL)
    .useValue({ end: async () => {} })
    .overrideProvider(EventStore)
    .useValue(store)
    .overrideProvider(Clock)
    .useValue(new FixedClock())
    // No Redis connection in unit tests.
    .overrideProvider(Enqueuer)
    .useValue(enqueuer)
    .compile();

  const app = moduleRef.createNestApplication({ bodyParser: false });
  app.useLogger(logger ?? false);
  configureApp(app);
  await app.init();
  return app;
}

function signedPost(
  app: INestApplication,
  body: string | Buffer,
  headers: Record<string, string | undefined> = {},
): request.Test {
  const raw = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
  const all: Record<string, string | undefined> = {
    'Content-Type': 'application/json',
    'X-Hub-Signature-256': computeSignature(raw, SECRET),
    'X-GitHub-Delivery': 'delivery-1',
    'X-GitHub-Event': 'push',
    ...headers,
  };
  let req = request(app.getHttpServer()).post(WEBHOOK_PATH);
  for (const [name, value] of Object.entries(all)) {
    if (value !== undefined) req = req.set(name, value);
  }
  // Send as a string: superagent JSON-serializes Buffers when Content-Type is
  // application/json, but passes strings through byte-for-byte.
  return req.send(raw.toString('utf8'));
}

describe('WebhooksController (POST /webhooks/github)', () => {
  let store: InMemoryEventStore;
  let app: INestApplication;

  beforeEach(async () => {
    store = new InMemoryEventStore();
    app = await createApp(store);
  });

  afterEach(async () => {
    await app.close();
  });

  it('accepts a first delivery with 202 and reports a repeat as a duplicate without changing the row', async () => {
    const first = JSON.stringify({ n: 1, sender: { login: 'octocat' } });
    const res1 = await signedPost(app, first, { 'X-GitHub-Delivery': 'abc-123' });
    expect(res1.status).toBe(202);
    expect(res1.body).toEqual({ status: 'accepted', deliveryId: 'abc-123' });

    const res2 = await signedPost(app, JSON.stringify({ n: 2 }), { 'X-GitHub-Delivery': 'abc-123' });
    expect(res2.status).toBe(200);
    expect(res2.body).toEqual({ status: 'duplicate', deliveryId: 'abc-123' });

    expect(store.size).toBe(1);
    expect(store.get('abc-123')).toMatchObject({
      deliveryId: 'abc-123',
      type: 'push',
      payload: { n: 1, sender: { login: 'octocat' } },
      occurredAt: RECEIVED_AT,
    });
  });

  it('returns 401 for a signature made with the wrong secret', async () => {
    const body = Buffer.from('{"a":1}');
    const res = await signedPost(app, body, {
      'X-Hub-Signature-256': computeSignature(body, 'other-secret'),
    });
    expect(res.status).toBe(401);
    expect(store.size).toBe(0);
  });

  it('returns 401 for a missing signature header', async () => {
    const res = await signedPost(app, '{"a":1}', { 'X-Hub-Signature-256': undefined });
    expect(res.status).toBe(401);
    expect(store.size).toBe(0);
  });

  it('returns 401 for a signature without the sha256= prefix', async () => {
    const body = Buffer.from('{"a":1}');
    const hex = computeSignature(body, SECRET).slice('sha256='.length);
    const res = await signedPost(app, body, { 'X-Hub-Signature-256': `sha1=${hex}` });
    expect(res.status).toBe(401);
    expect(store.size).toBe(0);
  });

  it('returns 400 when the delivery header is missing', async () => {
    const res = await signedPost(app, '{"a":1}', { 'X-GitHub-Delivery': undefined });
    expect(res.status).toBe(400);
    expect(store.size).toBe(0);
  });

  it('returns 400 when the event header is missing', async () => {
    const res = await signedPost(app, '{"a":1}', { 'X-GitHub-Event': undefined });
    expect(res.status).toBe(400);
    expect(store.size).toBe(0);
  });

  it('returns 401, not 400, for unsigned malformed JSON', async () => {
    const res = await signedPost(app, '{not json', { 'X-Hub-Signature-256': undefined });
    expect(res.status).toBe(401);
    expect(store.size).toBe(0);
  });

  it('returns 400 for signed malformed JSON', async () => {
    const res = await signedPost(app, '{not json');
    expect(res.status).toBe(400);
    expect(store.size).toBe(0);
  });

  it('verifies against the raw bytes, including unusual whitespace and key order', async () => {
    const body = '  {\n\t"zeta" :  1 ,\r\n  "alpha":{ "b":2,"a" : [ 1 ,2 ] }\n}\n\n';
    const res = await signedPost(app, body, { 'X-GitHub-Delivery': 'ws-1' });
    expect(res.status).toBe(202);
    expect(store.get('ws-1')?.payload).toEqual({ zeta: 1, alpha: { b: 2, a: [1, 2] } });
  });

  it.each([
    ['a colon', 'a:b'],
    ['only digits', '12345'],
    ['more than 128 characters', 'a'.repeat(129)],
  ])('returns 400 and stores nothing for a delivery ID with %s', async (_label, deliveryId) => {
    const res = await signedPost(app, '{"a":1}', { 'X-GitHub-Delivery': deliveryId });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Invalid X-GitHub-Delivery header');
    expect(store.size).toBe(0);
  });

  it('returns 503 without the Redis URL when the enqueuer fails', async () => {
    const redisUrl = 'redis://user:pass@host:6379';
    const enqueuer = new InMemoryEnqueuer();
    enqueuer.failWith = new Error(`connect ECONNREFUSED ${redisUrl}`);
    const failing = await createApp(new InMemoryEventStore(), undefined, enqueuer);
    try {
      const res = await signedPost(failing, '{"a":1}', { 'X-GitHub-Delivery': 'q-1' });
      expect(res.status).toBe(503);
      expect(res.body.message).toBe('Queue unavailable');
      expect(res.text).not.toContain(redisUrl);
      expect(res.text).not.toContain('pass');
      expect(enqueuer.enqueueCalls).toEqual(['q-1']);
    } finally {
      await failing.close();
    }
  });

  it('returns 503 when the store cannot reach the database', async () => {
    const failing = await createApp(new ConnectionRefusedStore());
    try {
      const res = await signedPost(failing, '{"a":1}');
      expect(res.status).toBe(503);
    } finally {
      await failing.close();
    }
  });
});

describe('WebhooksController logging', () => {
  it('never logs the secret or the received signature on a rejected request', async () => {
    const logger = new CapturingLogger();
    const stdout = jest.spyOn(process.stdout, 'write');
    const stderr = jest.spyOn(process.stderr, 'write');
    const app = await createApp(new InMemoryEventStore(), logger);
    try {
      const body = Buffer.from('{"a":1}');
      const badSignature = computeSignature(body, 'attacker-secret');
      const res = await signedPost(app, body, {
        'X-Hub-Signature-256': badSignature,
        'X-GitHub-Delivery': 'log-1',
      });
      expect(res.status).toBe(401);

      // A validly signed but rejected request: its (correct) signature must not leak either.
      const goodSignature = computeSignature(body, SECRET);
      const res2 = await signedPost(app, '{not json', { 'X-GitHub-Delivery': 'log-2' });
      expect(res2.status).toBe(400);

      const captured = [
        ...logger.lines,
        ...stdout.mock.calls.map((c) => String(c[0])),
        ...stderr.mock.calls.map((c) => String(c[0])),
      ].join('\n');

      // The controller did log the rejection, so the check below is meaningful.
      expect(captured).toContain('outcome=invalid_signature');
      expect(captured).toContain('delivery=log-1');
      expect(captured).toContain('outcome=invalid_json');

      for (const forbidden of [SECRET, badSignature, goodSignature]) {
        expect(captured).not.toContain(forbidden);
        expect(captured).not.toContain(forbidden.slice('sha256='.length));
      }
    } finally {
      await app.close();
      stdout.mockRestore();
      stderr.mockRestore();
    }
  });

  it('never logs the secret when Nest logs an unexpected (500) error', async () => {
    class ExplodingStore extends EventStore {
      insert(): Promise<InsertResult> {
        return Promise.reject(Object.assign(new Error('boom'), { code: '23502' }));
      }
    }
    const logger = new CapturingLogger();
    const app = await createApp(new ExplodingStore(), logger);
    try {
      const body = Buffer.from('{"a":1}');
      const signature = computeSignature(body, SECRET);
      const res = await signedPost(app, body);
      expect(res.status).toBe(500);

      const captured = logger.lines.join('\n');
      expect(captured).toContain('boom'); // Nest's exception filter output was captured
      expect(captured).not.toContain(SECRET);
      expect(captured).not.toContain(signature.slice('sha256='.length));
    } finally {
      await app.close();
    }
  });
});
