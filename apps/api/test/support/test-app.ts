import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import jwt from 'jsonwebtoken';
import { AppModule } from '../../src/app.module';
import { APP_CONFIG } from '../../src/config/config.module';
import type { AppConfig } from '../../src/config/env';
import { configureApp } from '../../src/configure-app';
import { PG_POOL } from '../../src/database/database.module';
import { DeadLetterStore } from '../../src/dlq/dead-letter-store';
import { AccessStore } from '../../src/auth/access-store';
import { GitHubClient } from '../../src/auth/github-client';
import { ReadStore } from '../../src/read/read-store';
import { Enqueuer } from '../../src/queue/enqueuer';
import { UpdateSource } from '../../src/stream/updates';
import { EventStore } from '../../src/webhooks/event-store';
import { FakeAccessStore } from '../fakes/fake-access-store';
import { FakeGitHubClient } from '../fakes/fake-github-client';
import { FakeReadStore } from '../fakes/fake-read-store';
import { FakeUpdateSource } from '../fakes/fake-update-source';
import { InMemoryDeadLetterStore } from '../fakes/in-memory-dead-letter-store';
import { InMemoryEnqueuer } from '../fakes/in-memory-enqueuer';
import { InMemoryEventStore } from '../fakes/in-memory-event-store';

export const JWT_SECRET = 'test-jwt-secret-0123456789abcdef-0123456789';

export const baseConfig: AppConfig = {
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

export interface TokenOptions {
  role?: string;
  sub?: string;
  repos?: string[];
  /** Seconds from now; negative for an expired token. */
  expiresIn?: number;
  secret?: string;
  noExp?: boolean;
  /** users.id: makes it a GitHub login session token. */
  uid?: string;
}

export function token(opts: TokenOptions = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const payload: Record<string, unknown> = { sub: opts.sub ?? 'tester', role: opts.role ?? 'viewer' };
  if (opts.repos) payload.repos = opts.repos;
  if (opts.uid) payload.uid = opts.uid;
  if (!opts.noExp) payload.exp = now + (opts.expiresIn ?? 3600);
  return jwt.sign(payload, opts.secret ?? JWT_SECRET, { algorithm: 'HS256' });
}

export interface TestApp {
  app: INestApplication;
  reads: FakeReadStore;
  enqueuer: InMemoryEnqueuer;
  updates: FakeUpdateSource;
  access: FakeAccessStore;
  github: FakeGitHubClient;
  deadLetters: InMemoryDeadLetterStore;
}

/** The full AppModule with every external dependency (Postgres, Redis) replaced by a fake. */
export async function createTestApp(config: Partial<AppConfig> = {}): Promise<TestApp> {
  const reads = new FakeReadStore();
  const enqueuer = new InMemoryEnqueuer();
  const updates = new FakeUpdateSource();
  const access = new FakeAccessStore();
  const github = new FakeGitHubClient();
  const deadLetters = new InMemoryDeadLetterStore();
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(APP_CONFIG)
    .useValue({ ...baseConfig, ...config })
    .overrideProvider(PG_POOL)
    .useValue({ end: async () => {} })
    .overrideProvider(EventStore)
    .useValue(new InMemoryEventStore())
    .overrideProvider(DeadLetterStore)
    .useValue(deadLetters)
    .overrideProvider(AccessStore)
    .useValue(access)
    .overrideProvider(GitHubClient)
    .useValue(github)
    .overrideProvider(ReadStore)
    .useValue(reads)
    .overrideProvider(Enqueuer)
    .useValue(enqueuer)
    .overrideProvider(UpdateSource)
    .useValue(updates)
    .compile();
  const app = moduleRef.createNestApplication({ bodyParser: false });
  app.useLogger(false);
  configureApp(app);
  await app.init();
  return { app, reads, enqueuer, updates, access, github, deadLetters };
}
