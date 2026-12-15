import type { DeploymentRow, StoredEvent } from './deployment';

/** The subset of `pg.Pool` / `pg.PoolClient` the repositories use. */
export interface Queryable {
  query<R extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: R[] }>;
}

export interface EventRepository {
  /** Returns the event whose `delivery_id` equals `deliveryId`, or null. */
  findByDeliveryId(deliveryId: string): Promise<StoredEvent | null>;
}

export interface DeploymentRepository {
  /** Inserts the row; does nothing when a row for `row.eventId` already exists. */
  insertIfAbsent(row: DeploymentRow): Promise<void>;
}

export interface DeadLetterInput {
  deliveryId: string;
  error: string;
  attempts: number;
  failedAt: Date;
}

/** The inserted dead letter. `eventId` is null when no event has the delivery ID. */
export interface InsertedDeadLetter {
  id: string;
  eventId: string | null;
}

export interface DeadLetterRepository {
  /**
   * Inserts an open dead letter for the event with `deliveryId`.
   * Returns null when an open dead letter already exists for that event.
   */
  insertOpen(input: DeadLetterInput): Promise<InsertedDeadLetter | null>;
}

interface EventDbRow extends Record<string, unknown> {
  id: string;
  delivery_id: string;
  type: string;
  occurred_at: Date;
  payload: unknown;
}

export class PgEventRepository implements EventRepository {
  constructor(private readonly db: Queryable) {}

  async findByDeliveryId(deliveryId: string): Promise<StoredEvent | null> {
    const { rows } = await this.db.query<EventDbRow>(
      'SELECT id, delivery_id, type, occurred_at, payload FROM events WHERE delivery_id = $1',
      [deliveryId],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      id: String(row.id),
      deliveryId: row.delivery_id,
      type: row.type,
      occurredAt: row.occurred_at,
      payload: row.payload,
    };
  }
}

export class PgDeploymentRepository implements DeploymentRepository {
  constructor(private readonly db: Queryable) {}

  async insertIfAbsent(row: DeploymentRow): Promise<void> {
    await this.db.query(
      `INSERT INTO deployments (event_id, service_id, sha, status, started_at, finished_at)
       VALUES ($1, NULL, $2, 'created', $3, NULL)
       ON CONFLICT (event_id) DO NOTHING`,
      [row.eventId, row.sha, row.startedAt],
    );
  }
}

interface DeadLetterDbRow extends Record<string, unknown> {
  id: string;
  event_id: string | null;
}

export class PgDeadLetterRepository implements DeadLetterRepository {
  constructor(private readonly db: Queryable) {}

  async insertOpen(input: DeadLetterInput): Promise<InsertedDeadLetter | null> {
    const { rows } = await this.db.query<DeadLetterDbRow>(
      `INSERT INTO dead_letters (event_id, error, attempts, failed_at)
       VALUES ((SELECT id FROM events WHERE delivery_id = $1), $2, $3, $4)
       ON CONFLICT (event_id) WHERE replayed_at IS NULL DO NOTHING
       RETURNING id, event_id`,
      [input.deliveryId, input.error, input.attempts, input.failedAt],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      id: String(row.id),
      eventId: row.event_id === null ? null : String(row.event_id),
    };
  }
}
