import { UnrecoverableError } from 'bullmq';
import { PermanentError } from './errors';

/** Job data for the events queue. The job ID equals the delivery ID. */
export interface EventJobData {
  deliveryId: string;
}

/** The fields of a BullMQ job the handler reads. */
export interface EventJob {
  data: EventJobData;
}

/** Anything that can run one Attempt for a delivery ID (EventProcessor in production). */
export interface JobProcessor {
  process(deliveryId: string): Promise<void>;
}

/**
 * Builds the BullMQ processor function.
 *
 * - `PermanentError` becomes `UnrecoverableError` with the same message, so
 *   BullMQ fails the job without further attempts (Req 3.4).
 * - Other `Error`s are rethrown unchanged and retried with backoff (Req 3.3).
 * - Non-`Error` throws become `Error('Non-error thrown')`, so nothing about the
 *   thrown value reaches BullMQ's stored failure reason.
 */
export function createJobHandler(processor: JobProcessor): (job: EventJob) => Promise<void> {
  return async (job) => {
    try {
      await processor.process(job.data.deliveryId);
    } catch (err) {
      if (err instanceof PermanentError) throw new UnrecoverableError(err.message);
      throw err instanceof Error ? err : new Error('Non-error thrown');
    }
  };
}
