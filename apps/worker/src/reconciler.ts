import type { DeadLetterWriteInput } from './dead-letter-writer';

export const RECONCILE_PAGE_SIZE = 100;

/** The fields of a BullMQ failed job that the reconciler reads. */
export interface FailedJob {
  id?: string;
  failedReason?: string;
  attemptsMade: number;
  finishedOn?: number;
}

/** The subset of BullMQ `Queue` the reconciler uses. `end` is inclusive. */
export interface FailedJobSource {
  getFailed(start: number, end: number): Promise<FailedJob[]>;
}

export interface DeadLetterSink {
  write(input: DeadLetterWriteInput): Promise<unknown>;
}

/**
 * Writes a dead letter for every job in the failed state (Req 6.8).
 * The writer's ON CONFLICT DO NOTHING makes repeated runs idempotent.
 *
 * All pages are read before any write, because the writer removes jobs whose
 * event is missing, which would shift later page offsets and skip jobs.
 * Returns the number of jobs passed to the writer.
 */
export async function reconcileFailedJobs(
  source: FailedJobSource,
  writer: DeadLetterSink,
  now: () => number = Date.now,
): Promise<number> {
  const jobs = new Map<string, FailedJob>();
  for (let start = 0; ; start += RECONCILE_PAGE_SIZE) {
    const page = await source.getFailed(start, start + RECONCILE_PAGE_SIZE - 1);
    for (const job of page) {
      if (job.id !== undefined && !jobs.has(job.id)) jobs.set(job.id, job);
    }
    if (page.length < RECONCILE_PAGE_SIZE) break;
  }

  for (const [id, job] of jobs) {
    await writer.write({
      deliveryId: id,
      error: new Error(job.failedReason ?? 'Unknown error'),
      attempts: job.attemptsMade,
      failedAt: new Date(job.finishedOn ?? now()),
    });
  }
  return jobs.size;
}
