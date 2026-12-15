// Feature: week2-queue-processing, Property 6: At most one open dead letter per event, and reconciliation covers every failed job
import fc from 'fast-check';
import { DeadLetterWriter, type JobRemover } from '../src/dead-letter-writer';
import { reconcileFailedJobs, type FailedJob, type FailedJobSource } from '../src/reconciler';
import {
  InMemoryDeadLetterRepository,
  InMemoryEventRepository,
} from './fakes/in-memory-repositories';

/** Failed set keyed by job ID; `remove` drops the job, as BullMQ `Queue.remove` does. */
class FakeFailedQueue implements FailedJobSource, JobRemover {
  readonly failed = new Map<string, FailedJob>();
  async getFailed(start: number, end: number): Promise<FailedJob[]> {
    return [...this.failed.values()].slice(start, end + 1);
  }
  async remove(jobId: string): Promise<void> {
    this.failed.delete(jobId);
  }
}

/**
 * Operations over job index `job`:
 * - `fail`: the job (fresh or replayed) exhausts its attempts and enters the failed set.
 * - `handler`: the worker `failed` handler writes the dead letter (omitted = crash).
 * - `reconcile`: a startup reconciler run.
 * - `replay`: the replay endpoint claims the job's open dead letter, then removes
 *   the failed job and adds a fresh one, which is pending until a later `fail`.
 */
type Op =
  | { kind: 'fail'; job: number; attempts: number }
  | { kind: 'handler'; job: number }
  | { kind: 'reconcile' }
  | { kind: 'replay'; job: number };

const JOBS = 4;
const jobArb = fc.integer({ min: 0, max: JOBS - 1 });
const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ kind: fc.constant('fail' as const), job: jobArb, attempts: fc.integer({ min: 1, max: 5 }) }),
  fc.record({ kind: fc.constant('handler' as const), job: jobArb }),
  fc.record({ kind: fc.constant('reconcile' as const) }),
  fc.record({ kind: fc.constant('replay' as const), job: jobArb }),
);

function deliveryId(job: number): string {
  return `d-${job}`;
}

function setup(hasEvent: boolean[]) {
  const events = new InMemoryEventRepository();
  hasEvent.forEach((has, i) => {
    if (has) {
      events.add({ id: `e-${i}`, deliveryId: deliveryId(i), type: 'deployment', occurredAt: new Date(0), payload: {} });
    }
  });
  const deadLetters = new InMemoryDeadLetterRepository(events);
  const queue = new FakeFailedQueue();
  const writer = new DeadLetterWriter(deadLetters, queue);
  return { events, deadLetters, queue, writer };
}

function openPerEvent(deadLetters: InMemoryDeadLetterRepository): Map<string, number> {
  const counts = new Map<string, number>();
  for (const row of deadLetters.open()) {
    if (row.eventId !== null) counts.set(row.eventId, (counts.get(row.eventId) ?? 0) + 1);
  }
  return counts;
}

describe('Property 6: dead-letter uniqueness and reconciliation', () => {
  it('never holds two open dead letters per event; a final reconcile covers every failed job', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.boolean(), { minLength: JOBS, maxLength: JOBS }),
        fc.array(opArb, { maxLength: 30 }),
        async (hasEvent, ops) => {
          const { events, deadLetters, queue, writer } = setup(hasEvent);
          // Every job starts in the failed set, as after a crash before any dead letter was written.
          for (let i = 0; i < JOBS; i++) {
            queue.failed.set(deliveryId(i), { id: deliveryId(i), failedReason: 'boom', attemptsMade: 5, finishedOn: 1_000 });
          }
          let clock = 2_000;

          for (const op of ops) {
            clock += 1;
            if (op.kind === 'fail') {
              const id = deliveryId(op.job);
              if (!queue.failed.has(id)) {
                queue.failed.set(id, { id, failedReason: `fail ${clock}`, attemptsMade: op.attempts, finishedOn: clock });
              }
            } else if (op.kind === 'handler') {
              const job = queue.failed.get(deliveryId(op.job));
              if (job) {
                await writer.write({
                  deliveryId: deliveryId(op.job),
                  error: new Error(job.failedReason),
                  attempts: job.attemptsMade,
                  failedAt: new Date(job.finishedOn ?? clock),
                });
              }
            } else if (op.kind === 'reconcile') {
              await reconcileFailedJobs(queue, writer, () => clock);
            } else {
              const eventId = events.idFor(deliveryId(op.job));
              const open = deadLetters.open().find((r) => r.eventId !== null && r.eventId === eventId);
              if (open && deadLetters.markReplayed(open.id, new Date(clock))) {
                await queue.remove(deliveryId(op.job)); // fresh job is pending, not failed
              }
            }

            for (const count of openPerEvent(deadLetters).values()) expect(count).toBe(1);
          }

          await reconcileFailedJobs(queue, writer, () => clock);

          const counts = openPerEvent(deadLetters);
          for (const count of counts.values()) expect(count).toBe(1);
          for (let i = 0; i < JOBS; i++) {
            const eventId = events.idFor(deliveryId(i));
            if (eventId === null) {
              // A job without an event is removed after its NULL event_id dead letter is written.
              expect(queue.failed.has(deliveryId(i))).toBe(false);
              expect(deadLetters.all().filter((r) => r.eventId === null).length).toBeGreaterThan(0);
            } else if (queue.failed.has(deliveryId(i))) {
              expect(counts.get(eventId)).toBe(1);
            }
          }
          // Only rows tied to an event are ever replayed.
          for (const row of deadLetters.all()) {
            if (row.replayedAt !== null) expect(row.eventId).not.toBeNull();
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it('writes a new open dead letter after a replayed job fails again', async () => {
    const { deadLetters, queue, writer } = setup([true]);
    queue.failed.set('d-0', { id: 'd-0', failedReason: 'first', attemptsMade: 5, finishedOn: 1_000 });
    await reconcileFailedJobs(queue, writer);
    const [first] = deadLetters.open();
    expect(first).toMatchObject({ eventId: 'e-0', attempts: 5, failedAt: new Date(1_000), error: 'first' });

    expect(deadLetters.markReplayed(first!.id, new Date(1_500))).toBe(true);
    await queue.remove('d-0');
    queue.failed.set('d-0', { id: 'd-0', failedReason: 'second', attemptsMade: 1, finishedOn: 2_000 });
    await reconcileFailedJobs(queue, writer);

    expect(deadLetters.open()).toEqual([
      expect.objectContaining({ eventId: 'e-0', attempts: 1, failedAt: new Date(2_000), error: 'second' }),
    ]);
    expect(deadLetters.all()).toHaveLength(2);
  });
});
