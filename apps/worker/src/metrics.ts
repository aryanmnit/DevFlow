import * as http from 'http';
import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from 'prom-client';

export const QUEUE_STATES = ['waiting', 'active', 'delayed', 'failed', 'prioritized'] as const;
export type QueueState = (typeof QUEUE_STATES)[number];

/** Reads job counts per state (BullMQ `Queue.getJobCounts`). */
export interface QueueCounter {
  name: string;
  getJobCounts(...states: QueueState[]): Promise<Record<string, number>>;
}

/** The fields of a finished BullMQ job the metrics read. */
export interface TimedJob {
  timestamp?: number;
  processedOn?: number;
  finishedOn?: number;
}

/**
 * Prometheus metrics for the worker: queue depth (sampled on scrape), job
 * processing latency, queue wait, outcomes and errors.
 */
export class WorkerMetrics {
  readonly registry = new Registry();
  readonly jobDuration: Histogram<'queue' | 'outcome'>;
  readonly jobWait: Histogram<'queue'>;
  readonly jobs: Counter<'queue' | 'outcome'>;
  readonly errors: Counter<'kind'>;
  readonly deadLetters: Counter;
  private readonly queues: QueueCounter[] = [];
  private readonly now: () => number;

  constructor(opts: { defaultMetrics?: boolean; now?: () => number } = {}) {
    this.now = opts.now ?? Date.now;
    if (opts.defaultMetrics ?? true) collectDefaultMetrics({ register: this.registry, prefix: 'devflow_worker_' });
    const registers = [this.registry];
    this.jobDuration = new Histogram({
      name: 'devflow_job_duration_seconds',
      help: 'Time from a job attempt starting to it finishing, by queue and outcome (completed, failed attempt)',
      labelNames: ['queue', 'outcome'],
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60],
      registers,
    });
    this.jobWait = new Histogram({
      name: 'devflow_job_wait_seconds',
      help: 'Time a job waited in the queue before its first attempt started',
      labelNames: ['queue'],
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 300],
      registers,
    });
    this.jobs = new Counter({
      name: 'devflow_jobs_total',
      help: 'Job attempts by queue and outcome',
      labelNames: ['queue', 'outcome'],
      registers,
    });
    this.errors = new Counter({
      name: 'devflow_errors_total',
      help: 'Worker errors by kind (worker, queue, redis, postgres, dead_letter_write, ...)',
      labelNames: ['kind'],
      registers,
    });
    this.deadLetters = new Counter({
      name: 'devflow_dead_letters_total',
      help: 'Events written to the dead-letter table',
      registers,
    });
    const queues = this.queues;
    new Gauge({
      name: 'devflow_queue_jobs',
      help: 'Jobs per queue and state, sampled at scrape time',
      labelNames: ['queue', 'state'],
      registers,
      async collect() {
        this.reset();
        for (const q of queues) {
          try {
            const counts = await q.getJobCounts(...QUEUE_STATES);
            for (const s of QUEUE_STATES) this.set({ queue: q.name, state: s }, counts[s] ?? 0);
          } catch {
            // Redis down: leave the series out rather than report zero.
          }
        }
      },
    });
  }

  watchQueue(queue: QueueCounter): void {
    this.queues.push(queue);
  }

  /** Records one finished attempt. A job that was retried counts its wait only on the first attempt. */
  observe(queue: string, outcome: 'completed' | 'failed', job: TimedJob | undefined, attemptsMade = 1): void {
    this.jobs.inc({ queue, outcome });
    if (!job?.processedOn) return;
    const end = job.finishedOn ?? this.now();
    this.jobDuration.observe({ queue, outcome }, Math.max(0, end - job.processedOn) / 1000);
    if (attemptsMade <= 1 && job.timestamp) this.jobWait.observe({ queue }, Math.max(0, job.processedOn - job.timestamp) / 1000);
  }
}

/** A bare HTTP server answering GET /metrics from `registry`, 404 otherwise. */
export function createMetricsServer(registry: Registry): http.Server {
  return http.createServer((req, res) => {
    if (req.method !== 'GET' || (req.url ?? '').split('?')[0] !== '/metrics') {
      res.writeHead(404).end();
      return;
    }
    registry.metrics().then(
      (body) => res.writeHead(200, { 'Content-Type': registry.contentType }).end(body),
      () => res.writeHead(500).end(),
    );
  });
}
