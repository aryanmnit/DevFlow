import { UnrecoverableError } from 'bullmq';
import { PermanentError } from '../src/errors';
import { createJobHandler, type JobProcessor } from '../src/job-handler';
import { Logger, type LogLevel } from '../src/logger';
import { createFailedHandler, type FailedEventJob } from '../src/main';
import type { DeadLetterSink } from '../src/reconciler';

function failingProcessor(thrown: unknown): JobProcessor {
  return {
    process: async () => {
      throw thrown;
    },
  };
}

describe('createJobHandler', () => {
  it('calls processor.process with job.data.deliveryId on success', async () => {
    const calls: string[] = [];
    const handler = createJobHandler({
      process: async (id) => {
        calls.push(id);
      },
    });
    await expect(handler({ data: { deliveryId: 'd-1' } })).resolves.toBeUndefined();
    expect(calls).toEqual(['d-1']);
  });

  it('converts PermanentError to UnrecoverableError with the same message', async () => {
    const handler = createJobHandler(failingProcessor(new PermanentError('event not found')));
    const err = await handler({ data: { deliveryId: 'd-1' } }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnrecoverableError);
    expect(err).not.toBeInstanceOf(PermanentError);
    expect((err as Error).message).toBe('event not found');
  });

  it('rethrows other Errors unchanged (same instance)', async () => {
    const original = new Error('connection reset');
    const handler = createJobHandler(failingProcessor(original));
    const err = await handler({ data: { deliveryId: 'd-1' } }).catch((e: unknown) => e);
    expect(err).toBe(original);
    expect(err).not.toBeInstanceOf(UnrecoverableError);
  });

  it.each([['a string with postgres://user:pw@host'], [42], [{ secret: 'x' }], [undefined]])(
    'replaces non-Error throw %p with Error("Non-error thrown")',
    async (thrown) => {
      const handler = createJobHandler(failingProcessor(thrown));
      const err = await handler({ data: { deliveryId: 'd-1' } }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(UnrecoverableError);
      expect((err as Error).message).toBe('Non-error thrown');
    },
  );
});

describe('createFailedHandler', () => {
  function setup(writeImpl: DeadLetterSink['write'] = async () => undefined) {
    const writes: Parameters<DeadLetterSink['write']>[0][] = [];
    const lines: Array<[LogLevel, string]> = [];
    const writer: DeadLetterSink = {
      write: async (input) => {
        writes.push(input);
        return writeImpl(input);
      },
    };
    const logger = new Logger((level, line) => lines.push([level, line]));
    const handler = createFailedHandler(writer, logger, () => 1_000);
    return { writes, lines, handler };
  }

  function job(state: string, overrides: Partial<FailedEventJob> = {}): FailedEventJob {
    return { id: 'd-1', attemptsMade: 3, finishedOn: 5_000, getState: async () => state, ...overrides };
  }

  it('writes a dead letter when the job is in the failed state', async () => {
    const { writes, handler } = setup();
    const err = new Error('boom');
    await handler(job('failed'), err);
    expect(writes).toEqual([
      { deliveryId: 'd-1', error: err, attempts: 3, failedAt: new Date(5_000) },
    ]);
  });

  it('falls back to now() when finishedOn is missing', async () => {
    const { writes, handler } = setup();
    await handler(job('failed', { finishedOn: undefined }), new Error('boom'));
    expect(writes[0]?.failedAt).toEqual(new Date(1_000));
  });

  it.each(['delayed', 'waiting', 'active', 'completed'])(
    'skips the write when state is %s',
    async (state) => {
      const { writes, handler } = setup();
      await handler(job(state), new Error('boom'));
      expect(writes).toEqual([]);
    },
  );

  it('skips undefined jobs and jobs without an id', async () => {
    const { writes, handler } = setup();
    await handler(undefined, new Error('boom'));
    await handler(job('failed', { id: undefined }), new Error('boom'));
    expect(writes).toEqual([]);
  });

  it('swallows writer errors and logs only the error name', async () => {
    const { lines, handler } = setup(async () => {
      throw new Error('postgres://user:pw@host down');
    });
    await expect(handler(job('failed'), new Error('boom'))).resolves.toBeUndefined();
    expect(lines).toEqual([
      ['error', 'level=error msg="dead letter write failed" jobId=d-1 error=Error'],
    ]);
  });
});
