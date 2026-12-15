import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { Enqueuer } from '../queue/enqueuer';
import { Clock } from './clock';
import { EventStore } from './event-store';
import { normalizeEvent } from './normalize';

export type IngestResult =
  | { status: 'accepted'; deliveryId: string }
  | { status: 'duplicate'; deliveryId: string };

const CONNECTION_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  '57P01', // admin_shutdown
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now
]);

// pg-pool rejects with this message (and no code) when connectionTimeoutMillis elapses.
const POOL_TIMEOUT_MESSAGE = 'timeout exceeded when trying to connect';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * True when `err` indicates the database could not be reached, as opposed to
 * a query-level failure. Checks nested `errors` (AggregateError from Node's
 * multi-address connect) recursively.
 */
export function isConnectionError(err: unknown): boolean {
  return check(err, 0);
}

function check(err: unknown, depth: number): boolean {
  if (!isRecord(err) || depth > 3) return false;

  const code = err.code;
  if (typeof code === 'string') {
    if (CONNECTION_ERROR_CODES.has(code)) return true;
    // SQLSTATE class 08: connection exception (08000, 08003, 08006, ...).
    if (/^08[0-9A-Z]{3}$/.test(code)) return true;
  }

  if (typeof err.message === 'string' && err.message.includes(POOL_TIMEOUT_MESSAGE)) {
    return true;
  }

  const nested = err.errors;
  if (Array.isArray(nested)) {
    return nested.some((e) => check(e, depth + 1));
  }
  return false;
}

@Injectable()
export class WebhooksService {
  constructor(
    private readonly store: EventStore,
    private readonly clock: Clock,
    private readonly enqueuer: Enqueuer,
  ) {}

  async ingest(deliveryId: string, eventType: string, payload: unknown): Promise<IngestResult> {
    const event = normalizeEvent({
      deliveryId,
      eventType,
      payload,
      receivedAt: this.clock.now(),
    });

    let inserted: boolean;
    try {
      ({ inserted } = await this.store.insert(event));
    } catch (err) {
      if (isConnectionError(err)) {
        // Fixed message: the underlying error may contain connection details.
        throw new ServiceUnavailableException('Database unavailable');
      }
      throw err;
    }

    // store.insert resolves only after COMMIT, so the job is added after the
    // event is durable (Req 2.5). Duplicates are enqueued too: BullMQ ignores
    // the add when the job exists, and it recovers a crash or Redis outage
    // that happened after an earlier commit (Req 2.1, 2.2).
    try {
      await this.enqueuer.enqueue(deliveryId);
    } catch {
      // Fixed message: the underlying error may contain the Redis URL (Req 2.6).
      throw new ServiceUnavailableException('Queue unavailable');
    }

    return inserted ? { status: 'accepted', deliveryId } : { status: 'duplicate', deliveryId };
  }
}
