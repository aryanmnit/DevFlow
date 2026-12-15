import { ServiceUnavailableException } from '@nestjs/common';
import * as fc from 'fast-check';
import { Clock } from '../src/webhooks/clock';
import { EventStore, type InsertResult } from '../src/webhooks/event-store';
import { normalizeEvent, type NormalizedEvent } from '../src/webhooks/normalize';
import { WebhooksService } from '../src/webhooks/webhooks.service';
import { InMemoryEnqueuer } from './fakes/in-memory-enqueuer';
import { InMemoryEventStore } from './fakes/in-memory-event-store';

class FixedClock extends Clock {
  constructor(private readonly at: Date) {
    super();
  }
  now(): Date {
    return this.at;
  }
}

class FailingStore extends EventStore {
  constructor(private readonly err: unknown) {
    super();
  }
  insert(): Promise<InsertResult> {
    return Promise.reject(this.err);
  }
}

const at = new Date('2024-01-01T00:00:00Z');

describe('WebhooksService', () => {
  it('accepts the first delivery and reports later ones as duplicates', async () => {
    const store = new InMemoryEventStore();
    const service = new WebhooksService(store, new FixedClock(at), new InMemoryEnqueuer());

    await expect(service.ingest('d1', 'push', { a: 1 })).resolves.toEqual({
      status: 'accepted',
      deliveryId: 'd1',
    });
    await expect(service.ingest('d1', 'push', { a: 2 })).resolves.toEqual({
      status: 'duplicate',
      deliveryId: 'd1',
    });
    expect(store.size).toBe(1);
    expect(store.get('d1')).toMatchObject({ payload: { a: 1 }, occurredAt: at });
  });

  it('maps connection errors to 503 with a fixed message', async () => {
    const err = Object.assign(new Error('connect ECONNREFUSED postgres://u:secret@db'), {
      code: 'ECONNREFUSED',
    });
    const service = new WebhooksService(new FailingStore(err), new FixedClock(at), new InMemoryEnqueuer());
    const result = service.ingest('d1', 'push', {});
    await expect(result).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(result).rejects.toThrow(/^Database unavailable$/);
  });

  it('propagates other errors unchanged', async () => {
    const err = Object.assign(new Error('boom'), { code: '23502' });
    const service = new WebhooksService(new FailingStore(err), new FixedClock(at), new InMemoryEnqueuer());
    await expect(service.ingest('d1', 'push', {})).rejects.toBe(err);
  });

  it('calls enqueue only after insert resolves', async () => {
    /** insert() stays pending until finish() is called. */
    class DeferredStore extends EventStore {
      calls = 0;
      private release: (() => void) | undefined;
      insert(): Promise<InsertResult> {
        this.calls += 1;
        return new Promise((resolve) => {
          this.release = () => resolve({ inserted: true });
        });
      }
      finish(): void {
        this.release?.();
      }
    }
    const store = new DeferredStore();
    const enqueuer = new InMemoryEnqueuer();
    const service = new WebhooksService(store, new FixedClock(at), enqueuer);

    const pending = service.ingest('d1', 'push', {});
    // Let pending microtasks run; enqueue must still be waiting on insert.
    await new Promise((r) => setImmediate(r));
    expect(store.calls).toBe(1);
    expect(enqueuer.enqueueCalls).toEqual([]);

    store.finish();
    await expect(pending).resolves.toEqual({ status: 'accepted', deliveryId: 'd1' });
    expect(enqueuer.enqueueCalls).toEqual(['d1']);
  });

  it('maps enqueue failures to 503 "Queue unavailable" without leaking the Redis URL', async () => {
    const redisUrl = 'redis://user:pass@host:6379';
    const enqueuer = new InMemoryEnqueuer();
    enqueuer.failWith = new Error(`connect ECONNREFUSED ${redisUrl}`);
    const service = new WebhooksService(new InMemoryEventStore(), new FixedClock(at), enqueuer);

    const err = await service.ingest('d1', 'push', {}).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ServiceUnavailableException);
    const ex = err as ServiceUnavailableException;
    expect(ex.message).toBe('Queue unavailable');
    const response = JSON.stringify(ex.getResponse());
    expect(response).not.toContain(redisUrl);
    expect(response).not.toContain('pass');
    expect(ex.message).not.toContain(redisUrl);
  });

  it('enqueues with the delivery ID for both a new and a repeated delivery', async () => {
    const enqueuer = new InMemoryEnqueuer();
    const service = new WebhooksService(new InMemoryEventStore(), new FixedClock(at), enqueuer);

    await expect(service.ingest('abc-1', 'push', {})).resolves.toMatchObject({ status: 'accepted' });
    expect(enqueuer.enqueueCalls).toEqual(['abc-1']);

    await expect(service.ingest('abc-1', 'push', {})).resolves.toMatchObject({ status: 'duplicate' });
    expect(enqueuer.enqueueCalls).toEqual(['abc-1', 'abc-1']);
    expect(enqueuer.jobs.get('abc-1')).toEqual({ deliveryId: 'abc-1' });
  });

  // Feature: week1-foundation, Property 5: Delivery ingestion is idempotent per delivery ID
  // **Validates: Requirements 5.3, 5.4, 5.5, 7.4, 7.5**
  it('accepts only the first delivery per ID and stores its normalized form', async () => {
    // Small ID pool so repeats are common.
    const deliveryArb = fc.record({
      deliveryId: fc.constantFrom('d1', 'd2', 'd3', 'd4', 'd5'),
      eventType: fc.constantFrom('push', 'pull_request', 'check_run', 'deployment'),
      payload: fc.oneof(
        fc.jsonValue(),
        fc.record({
          sender: fc.record({ login: fc.string() }),
          repository: fc.record({ id: fc.integer(), full_name: fc.string() }),
        }),
      ),
    });

    await fc.assert(
      fc.asyncProperty(fc.array(deliveryArb, { maxLength: 40 }), async (deliveries) => {
        const store = new InMemoryEventStore();
        const service = new WebhooksService(store, new FixedClock(at), new InMemoryEnqueuer());
        const expected = new Map<string, NormalizedEvent>();

        for (const d of deliveries) {
          const isFirst = !expected.has(d.deliveryId);
          if (isFirst) {
            expected.set(d.deliveryId, normalizeEvent({ ...d, receivedAt: at }));
          }
          const result = await service.ingest(d.deliveryId, d.eventType, d.payload);
          expect(result).toEqual({
            status: isFirst ? 'accepted' : 'duplicate',
            deliveryId: d.deliveryId,
          });
        }

        expect(store.size).toBe(expected.size);
        for (const [id, event] of expected) {
          expect(store.get(id)).toEqual(event);
        }
      }),
      { numRuns: 100 },
    );
  });

  // Feature: week2-queue-processing, Property 2: Every ingest enqueues one job per delivery ID
  // **Validates: Requirements 2.1, 2.2, 2.3, 2.4**
  it('enqueues on every ingest and leaves one job per distinct delivery ID', async () => {
    const deliveryArb = fc.record({
      deliveryId: fc.constantFrom('d1', 'd2', 'd3', 'd4', 'd5'),
      eventType: fc.constantFrom('push', 'pull_request', 'check_run', 'deployment'),
      payload: fc.jsonValue(),
    });

    await fc.assert(
      fc.asyncProperty(fc.array(deliveryArb, { maxLength: 40 }), async (deliveries) => {
        const enqueuer = new InMemoryEnqueuer();
        const service = new WebhooksService(new InMemoryEventStore(), new FixedClock(at), enqueuer);

        for (const d of deliveries) {
          await service.ingest(d.deliveryId, d.eventType, d.payload);
        }

        // One enqueue per ingest call, accepted or duplicate, in call order.
        expect(enqueuer.enqueueCalls).toEqual(deliveries.map((d) => d.deliveryId));

        const distinct = new Set(deliveries.map((d) => d.deliveryId));
        expect(new Set(enqueuer.jobs.keys())).toEqual(distinct);
        for (const [id, data] of enqueuer.jobs) {
          expect(Object.keys(data)).toEqual(['deliveryId']);
          expect(data).toEqual({ deliveryId: id });
        }
      }),
      { numRuns: 100 },
    );
  });
});
