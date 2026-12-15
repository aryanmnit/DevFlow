import type { DeploymentRow, StoredEvent } from '../../src/deployment';
import type {
  DeadLetterInput,
  DeadLetterRepository,
  DeploymentRepository,
  EventRepository,
  InsertedDeadLetter,
} from '../../src/repositories';

/** Test double for the `events` table, keyed by delivery ID (UNIQUE delivery_id). */
export class InMemoryEventRepository implements EventRepository {
  private readonly byDeliveryId = new Map<string, StoredEvent>();
  findCalls = 0;

  /** Adds an event; ignores a second event with the same delivery ID. */
  add(event: StoredEvent): void {
    if (!this.byDeliveryId.has(event.deliveryId)) {
      this.byDeliveryId.set(event.deliveryId, event);
    }
  }

  async findByDeliveryId(deliveryId: string): Promise<StoredEvent | null> {
    this.findCalls += 1;
    return this.byDeliveryId.get(deliveryId) ?? null;
  }

  /** Synchronous lookup used by the dead-letter fake's event_id subquery. */
  idFor(deliveryId: string): string | null {
    return this.byDeliveryId.get(deliveryId)?.id ?? null;
  }
}

/** Test double for `deployments` modeling UNIQUE (event_id): first write wins. */
export class InMemoryDeploymentRepository implements DeploymentRepository {
  private readonly byEventId = new Map<string, DeploymentRow>();
  insertCalls = 0;

  async insertIfAbsent(row: DeploymentRow): Promise<void> {
    this.insertCalls += 1;
    if (!this.byEventId.has(row.eventId)) {
      this.byEventId.set(row.eventId, { ...row });
    }
  }

  get(eventId: string): DeploymentRow | undefined {
    return this.byEventId.get(eventId);
  }

  all(): DeploymentRow[] {
    return [...this.byEventId.values()];
  }

  get size(): number {
    return this.byEventId.size;
  }
}

export interface StoredDeadLetter {
  id: string;
  eventId: string | null;
  error: string;
  attempts: number;
  failedAt: Date;
  replayedAt: Date | null;
}

/**
 * Test double for `dead_letters` modeling the partial unique index
 * `(event_id) WHERE replayed_at IS NULL`. NULL event IDs are never in conflict,
 * matching Postgres semantics.
 */
export class InMemoryDeadLetterRepository implements DeadLetterRepository {
  private readonly rows: StoredDeadLetter[] = [];
  private nextId = 1;

  constructor(private readonly events: InMemoryEventRepository) {}

  async insertOpen(input: DeadLetterInput): Promise<InsertedDeadLetter | null> {
    const eventId = this.events.idFor(input.deliveryId);
    if (
      eventId !== null &&
      this.rows.some((r) => r.eventId === eventId && r.replayedAt === null)
    ) {
      return null;
    }
    const id = String(this.nextId++);
    this.rows.push({
      id,
      eventId,
      error: input.error,
      attempts: input.attempts,
      failedAt: input.failedAt,
      replayedAt: null,
    });
    return { id, eventId };
  }

  /** Mirrors the replay claim: sets replayed_at on an open row. Returns false otherwise. */
  markReplayed(id: string, at: Date): boolean {
    const row = this.rows.find((r) => r.id === id);
    if (!row || row.replayedAt !== null) return false;
    row.replayedAt = at;
    return true;
  }

  all(): StoredDeadLetter[] {
    return this.rows.map((r) => ({ ...r }));
  }

  open(): StoredDeadLetter[] {
    return this.all().filter((r) => r.replayedAt === null);
  }
}
