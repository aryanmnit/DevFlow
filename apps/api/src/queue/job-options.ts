import type { JobsOptions } from 'bullmq';
import { BACKOFF_JITTER, MAX_ATTEMPTS } from './queue.constants';

/** Completed jobs are kept for one day (BullMQ `age` is in seconds). */
const COMPLETED_JOB_RETENTION_SECONDS = 24 * 60 * 60;

/**
 * Options for every event job. `jobId` equals the delivery ID so BullMQ ignores
 * a second add for the same delivery (Req 2.1, 2.3). Failed jobs are kept until
 * they are replayed (Req 6.9).
 */
export function buildJobOptions(deliveryId: string, backoffDelayMs: number): JobsOptions {
  return {
    jobId: deliveryId,
    attempts: MAX_ATTEMPTS,
    backoff: { type: 'exponential', delay: backoffDelayMs, jitter: BACKOFF_JITTER },
    removeOnComplete: { age: COMPLETED_JOB_RETENTION_SECONDS },
    removeOnFail: false,
  };
}
