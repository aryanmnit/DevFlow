import { DEAD_LETTER_ERROR_MAX } from '../src/constants';
import { DeadLetterWriter, type JobRemover } from '../src/dead-letter-writer';
import { reconcileFailedJobs, type FailedJob, type FailedJobSource } from '../src/reconciler';
import {
  InMemoryDeadLetterRepository,
  InMemoryEventRepository,
} from './fakes/in-memory-repositories';

/** In-memory failed set; `remove` drops the job, as BullMQ `Queue.remove` does. */
class FakeFailedQueue implements FailedJobSource, JobRemover {
  jobs: FailedJob[];
  removed: string[] = [];
  constructor(jobs: FailedJob[]) {
    this.jobs = jobs;
  }
  async getFailed(start: number, end: number): Promise<FailedJob[]> {
    return this.jobs.slice(start, end + 1);
  }
  async remove(jobId: string): Promise<void> {
    this.removed.push(jobId);
    this.jobs = this.jobs.filter((j) => j.id !== jobId);
  }
}

function setup(jobs: FailedJob[] = [], deliveryIdsWithEvents: string[] = []) {
  const events = new InMemoryEventRepository();
  deliveryIdsWithEvents.forEach((deliveryId, i) =>
    events.add({
      id: String(i + 1),
      deliveryId,
      type: 'push',
      occurredAt: new Date(0),
      payload: {},
    }),
  );
  const deadLetters = new InMemoryDeadLetterRepository(events);
  const queue = new FakeFailedQueue(jobs);
  const writer = new DeadLetterWriter(deadLetters, queue);
  return { events, deadLetters, queue, writer };
}

describe('DeadLetterWriter', () => {
  const failedAt = new Date('2026-01-01T00:00:00Z');

  it('inserts a dead letter with event id, attempts, formatted error, and failed_at', async () => {
    const { deadLetters, queue, writer } = setup([], ['d-1']);
    const err = new Error('boom\n    at foo (x.js:1:1)\npostgres://u:p@db/x');

    const inserted = await writer.write({ deliveryId: 'd-1', error: err, attempts: 5, failedAt });

    expect(inserted).toEqual({ id: '1', eventId: '1' });
    expect(deadLetters.all()).toEqual([
      {
        id: '1',
        eventId: '1',
        error: 'boom\npostgres://***@db/x',
        attempts: 5,
        failedAt,
        replayedAt: null,
      },
    ]);
    expect(queue.removed).toEqual([]);
  });

  it('truncates the error to the maximum length', async () => {
    const { deadLetters, writer } = setup([], ['d-1']);
    await writer.write({
      deliveryId: 'd-1',
      error: new Error('x'.repeat(DEAD_LETTER_ERROR_MAX + 50)),
      attempts: 1,
      failedAt,
    });
    expect(deadLetters.all()[0]?.error).toHaveLength(DEAD_LETTER_ERROR_MAX);
  });

  it('writes nothing more while an open dead letter exists', async () => {
    const { deadLetters, writer } = setup([], ['d-1']);
    const input = { deliveryId: 'd-1', error: new Error('a'), attempts: 5, failedAt };
    await writer.write(input);
    expect(await writer.write(input)).toBeNull();
    expect(deadLetters.all()).toHaveLength(1);
  });

  it('inserts a NULL event_id row and removes the job when no event exists', async () => {
    const { deadLetters, queue, writer } = setup([{ id: 'ghost', attemptsMade: 1 }]);
    const inserted = await writer.write({
      deliveryId: 'ghost',
      error: new Error('event not found'),
      attempts: 1,
      failedAt,
    });
    expect(inserted).toEqual({ id: '1', eventId: null });
    expect(deadLetters.all()[0]?.eventId).toBeNull();
    expect(queue.removed).toEqual(['ghost']);
  });
});

describe('reconcileFailedJobs', () => {
  it('writes one dead letter per failed job across pages, despite removals', async () => {
    // 250 jobs over 3 pages; every third job has no event and gets removed.
    const ids = Array.from({ length: 250 }, (_, i) => `d-${i}`);
    const withEvents = ids.filter((_, i) => i % 3 !== 0);
    const jobs: FailedJob[] = ids.map((id, i) => ({
      id,
      failedReason: `fail ${i}`,
      attemptsMade: 5,
      finishedOn: 1_000 + i,
    }));
    const { deadLetters, queue, writer } = setup(jobs, withEvents);

    expect(await reconcileFailedJobs(queue, writer)).toBe(250);

    const rows = deadLetters.all();
    expect(rows).toHaveLength(250);
    expect(rows.filter((r) => r.eventId === null)).toHaveLength(250 - withEvents.length);
    expect(rows[1]).toMatchObject({ error: 'fail 1', attempts: 5, failedAt: new Date(1_001) });
    expect(queue.jobs).toHaveLength(withEvents.length);
  });

  it('is idempotent across runs', async () => {
    const jobs: FailedJob[] = [
      { id: 'a', failedReason: 'x', attemptsMade: 5, finishedOn: 1 },
      { id: 'b', attemptsMade: 2 },
    ];
    const { deadLetters, queue, writer } = setup(jobs, ['a', 'b']);
    await reconcileFailedJobs(queue, writer, () => 42);
    await reconcileFailedJobs(queue, writer, () => 42);

    expect(deadLetters.all()).toHaveLength(2);
    expect(deadLetters.all()[1]).toMatchObject({
      error: 'Unknown error',
      attempts: 2,
      failedAt: new Date(42),
    });
  });

  it('handles an empty failed set', async () => {
    const { deadLetters, queue, writer } = setup();
    expect(await reconcileFailedJobs(queue, writer)).toBe(0);
    expect(deadLetters.all()).toEqual([]);
  });
});
