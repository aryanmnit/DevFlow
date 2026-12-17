import { DetectorClient } from '@devflow/detector';
import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { Pool } from 'pg';
import { ConfigError, loadWorkerConfig } from './config';
import { EVENTS_QUEUE } from './constants';
import { loadCorrelationConfig } from './correlation/config';
import { correlateIncident } from './correlation/engine';
import { PgCorrelationStore } from './correlation/store';
import { DeadLetterWriter, type JobRemover } from './dead-letter-writer';
import { loadDetectionConfig } from './detection/config';
import { PgIncidentStore } from './detection/incident-store';
import { DetectionScheduler } from './detection/scheduler';
import { createJobHandler, type EventJobData } from './job-handler';
import { createProvider, IncidentCopilot, loadLlmConfig, PgCopilotStore, type LlmConfig } from './llm';
import { Logger } from './logger';
import { EventProcessor } from './processor';
import { reconcileFailedJobs, type DeadLetterSink } from './reconciler';
import {
  PgDeadLetterRepository,
  PgDeploymentRepository,
  PgEventRepository,
} from './repositories';

export { createJobHandler } from './job-handler';
export type { EventJob, EventJobData, JobProcessor } from './job-handler';

/** Error names only: messages can contain connection URLs and are never logged. */
function errorName(err: unknown): string {
  return err instanceof Error ? err.name : typeof err;
}

/** Removes jobs from the BullMQ events queue (used for dead letters with no event). */
export class QueueJobRemover implements JobRemover {
  constructor(private readonly queue: Pick<Queue, 'getJob'>) {}

  async remove(jobId: string): Promise<void> {
    const job = await this.queue.getJob(jobId);
    if (job) await job.remove();
  }
}

/** The fields of a BullMQ job the `failed` handler reads. */
export interface FailedEventJob {
  id?: string;
  attemptsMade: number;
  finishedOn?: number;
  getState(): Promise<string>;
}

/**
 * Builds the `worker.on('failed')` listener. A dead letter is written only when
 * the job reached the failed state; earlier failures are retried by BullMQ.
 * Errors are logged and swallowed; the reconciler covers misses on next start.
 */
export function createFailedHandler(
  writer: DeadLetterSink,
  logger: Logger,
  now: () => number = Date.now,
): (job: FailedEventJob | undefined, err: Error) => Promise<void> {
  return async (job, err) => {
    if (!job || job.id === undefined) return;
    try {
      const state = await job.getState();
      if (state !== 'failed') return;
      await writer.write({
        deliveryId: job.id,
        error: err,
        attempts: job.attemptsMade,
        failedAt: new Date(job.finishedOn ?? now()),
      });
      logger.warn('job dead-lettered', { jobId: job.id, attempts: job.attemptsMade });
    } catch (handlerErr) {
      logger.error('dead letter write failed', { jobId: job.id, error: errorName(handlerErr) });
    }
  };
}

export async function main(): Promise<void> {
  const logger = new Logger();

  let config;
  let detection;
  let correlation;
  let llm: LlmConfig;
  try {
    config = loadWorkerConfig(process.env);
    detection = loadDetectionConfig(process.env);
    // Asserts the correlation weights sum to 1.
    correlation = loadCorrelationConfig(process.env);
    llm = loadLlmConfig(process.env);
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`${err.message}\n`);
      process.exit(1);
    }
    throw err;
  }

  const connection = new Redis(config.redisUrl, { maxRetriesPerRequest: null });
  // Connection errors are retried by ioredis; log the name only (no URL).
  connection.on('error', (err: unknown) => logger.error('redis error', { error: errorName(err) }));

  // A positive WORKER_DB_TIMEOUT_MS makes an unresponsive database fail the
  // Attempt (Retryable_Error) instead of hanging; 0 keeps pg's no-timeout default.
  const pool = new Pool({
    connectionString: config.databaseUrl,
    ...(config.dbTimeoutMs > 0
      ? { connectionTimeoutMillis: config.dbTimeoutMs, query_timeout: config.dbTimeoutMs }
      : {}),
  });
  pool.on('error', (err) => logger.error('postgres pool error', { error: errorName(err) }));

  const queue = new Queue<EventJobData>(EVENTS_QUEUE, { connection });
  queue.on('error', (err) => logger.error('queue error', { error: errorName(err) }));

  const processor = new EventProcessor(
    new PgEventRepository(pool),
    new PgDeploymentRepository(pool),
    config.postWriteDelayMs,
  );
  const writer = new DeadLetterWriter(new PgDeadLetterRepository(pool), new QueueJobRemover(queue));

  const worker = new Worker<EventJobData>(EVENTS_QUEUE, createJobHandler(processor), {
    connection,
    concurrency: config.concurrency,
    lockDuration: config.lockDurationMs,
    stalledInterval: config.lockDurationMs,
    // Keeps a job alive through several worker crashes (BullMQ default is 1).
    maxStalledCount: 5,
  });

  const onFailed = createFailedHandler(writer, logger);
  worker.on('failed', (job, err) => void onFailed(job, err));
  worker.on('error', (err) => logger.error('worker error', { error: errorName(err) }));

  // Anomaly detection scheduler; DETECTOR_SCAN_INTERVAL_MS=0 disables it.
  let detector: DetectorClient | null = null;
  let scheduler: DetectionScheduler | null = null;
  if (detection.scanIntervalMs > 0) {
    detector = new DetectorClient(detection.detectorUrl, detection.detectorTimeoutMs);
    const correlationStore = new PgCorrelationStore(pool);
    scheduler = new DetectionScheduler(
      {
        detector,
        store: new PgIncidentStore(pool),
        logger,
        correlator: { correlate: (i) => correlateIncident(correlationStore, correlation, i) },
        copilot: new IncidentCopilot({ store: new PgCopilotStore(pool), provider: createProvider(llm), logger }),
      },
      {
        intervalMs: detection.scanIntervalMs,
        lookbackMs: detection.scanLookbackMs,
        resolveQuietMs: detection.resolveQuietMs,
      },
    );
    scheduler.start();
  }

  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      logger.warn('second signal, exiting immediately', { signal });
      process.exit(1);
    }
    shuttingDown = true;
    logger.info('shutting down', { signal });
    void (async () => {
      try {
        await scheduler?.stop(); // waits for a running scan
        detector?.close();
        await worker.close(); // waits for active jobs
        await queue.close();
        await connection.quit();
        await pool.end();
        logger.info('shutdown complete');
        process.exit(0);
      } catch (err) {
        logger.error('shutdown failed', { error: errorName(err) });
        process.exit(1);
      }
    })();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  logger.info('worker started', {
    queue: EVENTS_QUEUE,
    concurrency: config.concurrency,
    lockDurationMs: config.lockDurationMs,
    detectorScanIntervalMs: detection.scanIntervalMs,
    llmProvider: llm.provider,
    llmModel: llm.provider === 'openai' ? llm.model : 'mock',
  });

  // Req 6.8: dead-letter any job that failed while no worker was recording it.
  try {
    const count = await reconcileFailedJobs(queue, writer);
    logger.info('reconciled failed jobs', { count });
  } catch (err) {
    logger.error('reconcile failed', { error: errorName(err) });
  }
}

if (require.main === module) {
  main().catch((err: unknown) => {
    new Logger().error('worker startup failed', { error: errorName(err) });
    process.exit(1);
  });
}
