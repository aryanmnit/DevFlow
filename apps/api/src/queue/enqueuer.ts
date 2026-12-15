import type { OnApplicationShutdown } from '@nestjs/common';
import type { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { buildJobOptions } from './job-options';
import { EVENT_JOB_NAME } from './queue.constants';

export type ReplaceResult = { status: 'queued' } | { status: 'busy'; state: string };

/** Data stored on every event job (Req 2.4). */
export interface EventJobData {
  deliveryId: string;
}

/** Adds event jobs to the events queue. Overridden with a fake in unit tests. */
export abstract class Enqueuer {
  /** Adds the job; a no-op in BullMQ when a job with this id already exists. */
  abstract enqueue(deliveryId: string): Promise<void>;
  /** Removes any existing job with this id, then adds a fresh one. Used by replay. */
  abstract replace(deliveryId: string): Promise<ReplaceResult>;
}

/** Job states in which the event is still queued or running, so replay must not touch it. */
const BUSY_STATES: ReadonlySet<string> = new Set(['waiting', 'delayed', 'active', 'prioritized']);

export class BullMqEnqueuer extends Enqueuer implements OnApplicationShutdown {
  constructor(
    private readonly queue: Queue<EventJobData>,
    private readonly connection: Redis,
    private readonly backoffDelayMs: number,
  ) {
    super();
  }

  async enqueue(deliveryId: string): Promise<void> {
    await this.add(deliveryId);
  }

  async replace(deliveryId: string): Promise<ReplaceResult> {
    const job = await this.queue.getJob(deliveryId);
    if (job) {
      const state = await job.getState();
      if (BUSY_STATES.has(state)) {
        return { status: 'busy', state };
      }
      await job.remove();
    }
    await this.add(deliveryId);
    return { status: 'queued' };
  }

  async onApplicationShutdown(): Promise<void> {
    await this.queue.close();
    await this.connection.quit().catch(() => this.connection.disconnect());
  }

  private async add(deliveryId: string): Promise<void> {
    await this.queue.add(
      EVENT_JOB_NAME,
      { deliveryId },
      buildJobOptions(deliveryId, this.backoffDelayMs),
    );
  }
}
