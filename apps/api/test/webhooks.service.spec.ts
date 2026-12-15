import { ServiceUnavailableException } from '@nestjs/common';
import * as fc from 'fast-check';
import { Clock } from '../src/webhooks/clock';
import { EventStore, type InsertResult } from '../src/webhooks/event-store';
import { normalizeEvent, type NormalizedEvent } from '../src/webhooks/normalize';
import { WebhooksService } from '../src/webhooks/webhooks.service';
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
    const service = new WebhooksService(store, new FixedClock(at));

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
    const service = new WebhooksService(new FailingStore(err), new FixedClock(at));
    const result = service.ingest('d1', 'push', {});
    await expect(result).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(result).rejects.toThrow(/^Database unavailable$/);
  });

  it('propagates other errors unchanged', async () => {
    const err = Object.assign(new Error('boom'), { code: '23502' });
    const service = new WebhooksService(new FailingStore(err), new FixedClock(at));
    await expect(service.ingest('d1', 'push', {})).rejects.toBe(err);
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
        const service = new WebhooksService(store, new FixedClock(at));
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
});
