/**
 * Shared harness for the Week 2 replay and chaos tests (Req 10).
 *
 * Starts TimescaleDB and Redis in containers, applies the schema, and spawns
 * the built API (`apps/api/dist/main.js`) and Worker (`apps/worker/dist/main.js`)
 * as separate OS processes. Secrets are generated per run and never logged.
 *
 * Only used by `pnpm test:e2e`; `pnpm test` never loads this file.
 */
import { spawn, type ChildProcess } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { RedisContainer, type StartedRedisContainer } from '@testcontainers/redis';
import { getContainerRuntimeClient } from 'testcontainers';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { Client, Pool } from 'pg';

/** An HS256 dev JWT (same claims as scripts/mint-dev-jwt.mjs), valid for one hour. */
export function signDevJwt(secret: string, role: 'admin' | 'viewer'): string {
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: `e2e-${role}`, role, iat: now, exp: now + 3600 })}`;
  return `${unsigned}.${crypto.createHmac('sha256', secret).update(unsigned).digest('base64url')}`;
}

export const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
export const API_ENTRY = path.join(REPO_ROOT, 'apps', 'api', 'dist', 'main.js');
export const WORKER_ENTRY = path.join(REPO_ROOT, 'apps', 'worker', 'dist', 'main.js');
export const MIGRATIONS = [
  path.join(REPO_ROOT, 'infra', 'database', '001_init.sql'),
  path.join(REPO_ROOT, 'infra', 'database', '002_week2.sql'),
  path.join(REPO_ROOT, 'infra', 'database', '003_week4.sql'),
  path.join(REPO_ROOT, 'infra', 'database', '004_week5.sql'),
];

export const POSTGRES_IMAGE = 'timescale/timescaledb:latest-pg16';
export const REDIS_IMAGE = 'redis:7';
/** Must match EVENTS_QUEUE in both apps/api and apps/worker. */
export const EVENTS_QUEUE = 'events';

export const QUEUE_BACKOFF_DELAY_MS = 200;
export const WORKER_LOCK_DURATION_MS = 2000;

/** Job states that mean the queue still has work to do. */
export const PENDING_STATES = ['waiting', 'delayed', 'active', 'prioritized', 'waiting-children'] as const;

const MAX_CAPTURED_OUTPUT = 200_000;

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Polls `check` until it returns a non-undefined value or the timeout elapses. */
export async function waitFor<T>(
  description: string,
  check: () => Promise<T | undefined>,
  { timeoutMs = 60_000, intervalMs = 100 }: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value !== undefined) return value;
    } catch (err) {
      lastError = err;
    }
    await sleep(intervalMs);
  }
  const suffix = lastError instanceof Error ? ` (last error: ${lastError.name})` : '';
  throw new Error(`Timed out after ${timeoutMs} ms waiting for ${description}${suffix}`);
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => {
        if (address && typeof address === 'object') resolve(address.port);
        else reject(new Error('Could not allocate a port'));
      });
    });
  });
}

/** A spawned API or Worker process with captured output and an exit promise. */
export class ManagedProcess {
  private output = '';
  readonly exited: Promise<number | null>;
  private exitCode: number | null | undefined;

  constructor(
    readonly name: string,
    readonly child: ChildProcess,
  ) {
    const capture = (chunk: Buffer): void => {
      this.output += chunk.toString('utf8');
      if (this.output.length > MAX_CAPTURED_OUTPUT) {
        this.output = this.output.slice(-MAX_CAPTURED_OUTPUT);
      }
    };
    child.stdout?.on('data', capture);
    child.stderr?.on('data', capture);
    this.exited = new Promise((resolve) => {
      child.once('exit', (code) => {
        this.exitCode = code;
        resolve(code);
      });
      child.once('error', () => {
        this.exitCode = null;
        resolve(null);
      });
    });
  }

  get running(): boolean {
    return this.exitCode === undefined;
  }

  /** Captured stdout and stderr, for diagnosing failures. */
  logs(): string {
    return this.output;
  }

  /** Hard kill (TerminateProcess on Windows). Resolves once the process has exited. */
  async kill(): Promise<void> {
    if (!this.running) return;
    this.child.kill('SIGKILL');
    await this.exited;
  }

  /** Graceful stop request. Resolves with the exit code. */
  async terminate(signal: NodeJS.Signals = 'SIGTERM'): Promise<number | null> {
    if (!this.running) return this.exitCode ?? null;
    this.child.kill(signal);
    return this.exited;
  }
}

export interface WorkerOptions {
  postWriteDelayMs?: number;
  concurrency?: number;
  /** WORKER_DB_TIMEOUT_MS; unset keeps the worker's default (no timeout). */
  dbTimeoutMs?: number;
}

export interface WebhookResponse {
  status: number;
  body: unknown;
}

export interface SignedRequest {
  body: Buffer;
  headers: Record<string, string>;
}

/** Builds a minimal GitHub `deployment` webhook payload. Omit `sha` to build an invalid one. */
export function deploymentPayload(opts: { sha?: string; createdAt?: string; repoId?: number } = {}): object {
  const deployment: Record<string, unknown> = {
    id: 1,
    environment: 'production',
    created_at: opts.createdAt ?? '2024-01-01T00:00:00Z',
  };
  if (opts.sha !== undefined) deployment.sha = opts.sha;
  return {
    action: 'created',
    deployment,
    repository: { id: opts.repoId ?? 4242, full_name: 'devflow/e2e-demo' },
    sender: { login: 'e2e-bot' },
  };
}

/** A GUID-style delivery ID, like GitHub's. */
export function newDeliveryId(): string {
  return crypto.randomUUID();
}

export class E2eHarness {
  readonly webhookSecret = crypto.randomBytes(32).toString('hex');
  readonly jwtSecret = crypto.randomBytes(32).toString('hex');
  /** Admin dev JWT (no repos claim), signed like scripts/mint-dev-jwt.mjs. */
  get adminToken(): string {
    return signDevJwt(this.jwtSecret, 'admin');
  }

  private postgres?: StartedPostgreSqlContainer;
  private redis?: StartedRedisContainer;
  private queueConnection?: Redis;
  private _queue?: Queue;
  private _pool?: Pool;
  private readonly processes = new Set<ManagedProcess>();
  private databasePaused = false;

  apiPort = 0;
  api?: ManagedProcess;
  worker?: ManagedProcess;

  get databaseUrl(): string {
    if (!this.postgres) throw new Error('Harness not started');
    return this.postgres.getConnectionUri();
  }

  get redisUrl(): string {
    if (!this.redis) throw new Error('Harness not started');
    return this.redis.getConnectionUrl();
  }

  get apiUrl(): string {
    return `http://127.0.0.1:${this.apiPort}`;
  }

  /** BullMQ view of the `events` queue for reading job state. */
  get queue(): Queue {
    if (!this._queue) throw new Error('Harness not started');
    return this._queue;
  }

  /** Pool for assertions against the test database. */
  get db(): Pool {
    if (!this._pool) throw new Error('Harness not started');
    return this._pool;
  }

  /** Starts containers, applies migrations, and opens the queue and DB clients. */
  async start(): Promise<void> {
    for (const file of [API_ENTRY, WORKER_ENTRY]) {
      if (!fs.existsSync(file)) {
        throw new Error(`Missing build output ${path.relative(REPO_ROOT, file)}; run pnpm build first`);
      }
    }

    const dbPassword = crypto.randomBytes(16).toString('hex');
    [this.postgres, this.redis] = await Promise.all([
      new PostgreSqlContainer(POSTGRES_IMAGE)
        .withDatabase('devflow')
        .withUsername('devflow')
        .withPassword(dbPassword)
        .start(),
      new RedisContainer(REDIS_IMAGE).start(),
    ]);

    await this.applyMigrations();

    this._pool = new Pool({ connectionString: this.databaseUrl, max: 4 });
    this.queueConnection = new Redis(this.redisUrl, { maxRetriesPerRequest: null });
    this._queue = new Queue(EVENTS_QUEUE, { connection: this.queueConnection });
  }

  /** Applies MIGRATIONS (001-004) in order; fails if any errors (Req 1.5, 10.1). */
  private async applyMigrations(): Promise<void> {
    const client = new Client({ connectionString: this.databaseUrl });
    await client.connect();
    try {
      for (const file of MIGRATIONS) {
        await client.query(fs.readFileSync(file, 'utf8'));
      }
    } finally {
      await client.end();
    }
  }

  private baseEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    // Never let a developer's local settings leak into the test processes.
    for (const key of [
      'PORT',
      'DATABASE_URL',
      'REDIS_URL',
      'GITHUB_WEBHOOK_SECRET',
      'JWT_SECRET',
      'AUTH_DEV_TOKENS',
      'GITHUB_OAUTH_CLIENT_ID',
      'GITHUB_OAUTH_CLIENT_SECRET',
      'METRICS_PORT',
      'OTEL_EXPORTER_OTLP_ENDPOINT',
      'OTEL_TRACES_EXPORTER',
      'LLM_PROVIDER',
      'LLM_API_KEY',
      'LLM_BASE_URL',
      'LLM_MODEL',
      'DETECTOR_SCAN_INTERVAL_MS',
      'WEBHOOK_RATE_LIMIT',
      'WEBHOOK_RATE_WINDOW_MS',
      'QUEUE_BACKOFF_DELAY_MS',
      'WORKER_CONCURRENCY',
      'WORKER_LOCK_DURATION_MS',
      'WORKER_POST_WRITE_DELAY_MS',
      'WORKER_DB_TIMEOUT_MS',
    ]) {
      delete env[key];
    }
    env.DATABASE_URL = this.databaseUrl;
    env.REDIS_URL = this.redisUrl;
    env.NODE_ENV = 'test';
    // Several API and worker processes start and stop; no Prometheus listeners needed.
    env.METRICS_PORT = '0';
    // Offline copilot and no detection scheduler in these tests.
    env.LLM_PROVIDER = 'mock';
    env.DETECTOR_SCAN_INTERVAL_MS = '0';
    return env;
  }

  private spawnNode(name: string, entry: string, env: NodeJS.ProcessEnv): ManagedProcess {
    const child = spawn(process.execPath, [entry], {
      cwd: REPO_ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const proc = new ManagedProcess(name, child);
    this.processes.add(proc);
    void proc.exited.then(() => this.processes.delete(proc));
    return proc;
  }

  /** Spawns the API on a free port and waits until it answers HTTP requests. */
  async startApi(): Promise<ManagedProcess> {
    if (this.api?.running) throw new Error('API already running');
    this.apiPort = await freePort();
    const env = this.baseEnv();
    env.PORT = String(this.apiPort);
    env.GITHUB_WEBHOOK_SECRET = this.webhookSecret;
    env.JWT_SECRET = this.jwtSecret;
    // The replay test sends 1,000+ deliveries from one IP; the per-IP limit is tested in the API unit tests.
    env.WEBHOOK_RATE_LIMIT = '100000';
    env.QUEUE_BACKOFF_DELAY_MS = String(QUEUE_BACKOFF_DELAY_MS);
    this.api = this.spawnNode('api', API_ENTRY, env);
    await this.waitForApiReady(this.api);
    return this.api;
  }

  /** Ready means the HTTP server answers any request (GET / returns 404). */
  async waitForApiReady(api: ManagedProcess, timeoutMs = 60_000): Promise<void> {
    await waitFor(
      'API readiness',
      async () => {
        if (!api.running) {
          throw new Error(`API exited early:\n${api.logs()}`);
        }
        try {
          const res = await fetch(`${this.apiUrl}/`, { signal: AbortSignal.timeout(1000) });
          await res.arrayBuffer();
          return true;
        } catch {
          return undefined;
        }
      },
      { timeoutMs, intervalMs: 200 },
    ).catch((err: unknown) => {
      // Surface process exit errors immediately instead of as a timeout.
      if (!api.running) throw new Error(`API exited before becoming ready:\n${api.logs()}`);
      throw err;
    });
  }

  /** Spawns a Worker process. Only one harness-managed worker runs at a time. */
  startWorker(opts: WorkerOptions = {}): ManagedProcess {
    if (this.worker?.running) throw new Error('Worker already running');
    const env = this.baseEnv();
    env.WORKER_LOCK_DURATION_MS = String(WORKER_LOCK_DURATION_MS);
    env.WORKER_POST_WRITE_DELAY_MS = String(opts.postWriteDelayMs ?? 0);
    env.WORKER_CONCURRENCY = String(opts.concurrency ?? 1);
    if (opts.dbTimeoutMs !== undefined) env.WORKER_DB_TIMEOUT_MS = String(opts.dbTimeoutMs);
    this.worker = this.spawnNode('worker', WORKER_ENTRY, env);
    return this.worker;
  }

  /** SIGKILLs the current worker and waits for it to exit. */
  async killWorker(): Promise<void> {
    await this.worker?.kill();
  }

  /** SIGKILLs the current worker, then starts a new one with the given options. */
  async restartWorker(opts: WorkerOptions = {}): Promise<ManagedProcess> {
    await this.killWorker();
    return this.startWorker(opts);
  }

  /** Builds the raw body and GitHub headers, signed with this run's webhook secret. */
  signWebhook(payload: unknown, deliveryId: string, eventType = 'deployment'): SignedRequest {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const signature =
      'sha256=' + crypto.createHmac('sha256', this.webhookSecret).update(body).digest('hex');
    return {
      body,
      headers: {
        'content-type': 'application/json',
        'x-github-delivery': deliveryId,
        'x-github-event': eventType,
        'x-hub-signature-256': signature,
      },
    };
  }

  /** Sends one signed delivery to POST /webhooks/github. */
  async sendWebhook(payload: unknown, deliveryId: string, eventType = 'deployment'): Promise<WebhookResponse> {
    const { body, headers } = this.signWebhook(payload, deliveryId, eventType);
    return this.post('/webhooks/github', body, headers);
  }

  /** Calls POST /dlq/:id/replay with an admin JWT. */
  async replayDeadLetter(id: string | number, token: string = this.adminToken): Promise<WebhookResponse> {
    return this.post(`/dlq/${id}/replay`, Buffer.alloc(0), { authorization: `Bearer ${token}` });
  }

  private async post(urlPath: string, body: Buffer, headers: Record<string, string>): Promise<WebhookResponse> {
    const res = await fetch(`${this.apiUrl}${urlPath}`, {
      method: 'POST',
      headers,
      body: new Uint8Array(body),
    });
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = text.length > 0 ? JSON.parse(text) : null;
    } catch {
      // keep raw text
    }
    return { status: res.status, body: parsed };
  }

  /** Current BullMQ state of a job, or undefined when no job has that ID. */
  async getJobState(jobId: string): Promise<string | undefined> {
    const job = await this.queue.getJob(jobId);
    if (!job) return undefined;
    const state = await job.getState();
    return state === 'unknown' ? undefined : state;
  }

  /** Waits until the job is in one of the given states and returns that state. */
  async waitForJobState(
    jobId: string,
    states: readonly string[],
    timeoutMs = 60_000,
  ): Promise<string> {
    return waitFor(
      `job ${jobId} to reach ${states.join('/')}`,
      async () => {
        const state = await this.getJobState(jobId);
        return state !== undefined && states.includes(state) ? state : undefined;
      },
      { timeoutMs, intervalMs: 50 },
    );
  }

  /** Number of jobs in waiting, delayed, active, prioritized, or waiting-children. */
  async pendingJobCount(): Promise<number> {
    const counts = await this.queue.getJobCounts(...PENDING_STATES);
    return Object.values(counts).reduce((sum, n) => sum + n, 0);
  }

  /**
   * Waits until the queue has no waiting, delayed, or active jobs, observed on
   * `stableChecks` consecutive polls so a job between states is not missed.
   */
  async waitForQueueIdle(timeoutMs = 120_000, stableChecks = 3): Promise<void> {
    let idleStreak = 0;
    await waitFor(
      'the events queue to drain',
      async () => {
        idleStreak = (await this.pendingJobCount()) === 0 ? idleStreak + 1 : 0;
        return idleStreak >= stableChecks ? true : undefined;
      },
      { timeoutMs, intervalMs: 200 },
    );
  }

  /**
   * Simulates a database outage by freezing the Postgres container (`docker pause`).
   *
   * Pausing is used instead of stop/start because Docker may assign a new
   * ephemeral host port on restart, which would invalidate the DATABASE_URL the
   * spawned API and Worker already hold. While paused, TCP connects still
   * succeed but Postgres never answers, so clients hang until a timeout fires
   * (see WorkerOptions.dbTimeoutMs). Do not query `db` while paused.
   */
  async pauseDatabase(): Promise<void> {
    if (!this.postgres) throw new Error('Harness not started');
    if (this.databasePaused) return;
    const client = await getContainerRuntimeClient();
    await client.container.getById(this.postgres.getId()).pause();
    this.databasePaused = true;
  }

  /** Ends the outage started by pauseDatabase(); the mapped port is unchanged. */
  async unpauseDatabase(): Promise<void> {
    if (!this.postgres || !this.databasePaused) return;
    const client = await getContainerRuntimeClient();
    await client.container.getById(this.postgres.getId()).unpause();
    this.databasePaused = false;
  }

  /** Kills all spawned processes, closes clients, and stops containers. */
  async stop(): Promise<void> {
    await this.unpauseDatabase().catch(() => undefined);
    await Promise.all([...this.processes].map((p) => p.kill()));
    this.processes.clear();
    await this._queue?.close().catch(() => undefined);
    await this.queueConnection?.quit().catch(() => undefined);
    await this._pool?.end().catch(() => undefined);
    await Promise.all([
      this.postgres?.stop().catch(() => undefined),
      this.redis?.stop().catch(() => undefined),
    ]);
    this._queue = undefined;
    this.queueConnection = undefined;
    this._pool = undefined;
    this.postgres = undefined;
    this.redis = undefined;
  }
}
