import { Enqueuer, type EventJobData, type ReplaceResult } from '../../src/queue/enqueuer';

/**
 * Test double for Enqueuer. Models BullMQ's job-ID deduplication: an add for
 * an existing job ID leaves the job map unchanged.
 */
export class InMemoryEnqueuer extends Enqueuer {
  /** Delivery IDs passed to `enqueue`, in call order. */
  readonly enqueueCalls: string[] = [];
  /** Delivery IDs passed to `replace`, in call order. */
  readonly replaceCalls: string[] = [];
  /** Jobs by job ID (= delivery ID). */
  readonly jobs = new Map<string, EventJobData>();
  /** When set, `enqueue` and `replace` reject with this error. */
  failWith: Error | undefined;
  /** Result returned by `replace` when it does not fail. */
  replaceResult: ReplaceResult = { status: 'queued' };

  async enqueue(deliveryId: string): Promise<void> {
    this.enqueueCalls.push(deliveryId);
    if (this.failWith) throw this.failWith;
    if (!this.jobs.has(deliveryId)) {
      this.jobs.set(deliveryId, { deliveryId });
    }
  }

  async replace(deliveryId: string): Promise<ReplaceResult> {
    this.replaceCalls.push(deliveryId);
    if (this.failWith) throw this.failWith;
    if (this.replaceResult.status === 'queued') {
      // Remove-then-add: the job is replaced with a fresh one.
      this.jobs.delete(deliveryId);
      this.jobs.set(deliveryId, { deliveryId });
    }
    return this.replaceResult;
  }

  /** Incident ids passed to `requestSummary`, in call order. */
  readonly summaryRequests: string[] = [];

  async requestSummary(incidentId: string): Promise<void> {
    if (this.failWith) throw this.failWith;
    this.summaryRequests.push(incidentId);
  }
}
