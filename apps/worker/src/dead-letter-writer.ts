import { formatDeadLetterError } from './format-error';
import type { DeadLetterRepository, InsertedDeadLetter } from './repositories';

/** Removes a job from the events queue. Implemented over BullMQ `Queue` in main.ts. */
export interface JobRemover {
  remove(jobId: string): Promise<void>;
}

export interface DeadLetterWriteInput {
  /** The job ID, which equals the event's delivery ID. */
  deliveryId: string;
  /** The final error. Only its message is stored, after formatting. */
  error: unknown;
  attempts: number;
  failedAt: Date;
}

/** Records a job's final failure in `dead_letters`. Safe to call any number of times per job. */
export class DeadLetterWriter {
  constructor(
    private readonly deadLetters: DeadLetterRepository,
    private readonly jobs: JobRemover,
  ) {}

  /**
   * Inserts an open dead letter, or does nothing when one is already open for
   * the event. Returns the inserted row, or null when nothing was inserted.
   */
  async write(input: DeadLetterWriteInput): Promise<InsertedDeadLetter | null> {
    const inserted = await this.deadLetters.insertOpen({
      deliveryId: input.deliveryId,
      error: formatDeadLetterError(input.error),
      attempts: input.attempts,
      failedAt: input.failedAt,
    });
    // A NULL event_id is not covered by the partial unique index, so leaving
    // the job in the failed set would make every reconciler run insert another
    // row. Such a dead letter cannot be replayed anyway.
    if (inserted && inserted.eventId === null) {
      await this.jobs.remove(input.deliveryId);
    }
    return inserted;
  }
}
