import { EventStore, type InsertResult } from '../../src/webhooks/event-store';
import type { NormalizedEvent } from '../../src/webhooks/normalize';

/** Test double for EventStore: first write per delivery ID wins. */
export class InMemoryEventStore extends EventStore {
  private readonly events = new Map<string, NormalizedEvent>();

  async insert(event: NormalizedEvent): Promise<InsertResult> {
    if (this.events.has(event.deliveryId)) {
      return { inserted: false };
    }
    this.events.set(event.deliveryId, event);
    return { inserted: true };
  }

  get(deliveryId: string): NormalizedEvent | undefined {
    return this.events.get(deliveryId);
  }

  all(): NormalizedEvent[] {
    return [...this.events.values()];
  }

  get size(): number {
    return this.events.size;
  }
}
