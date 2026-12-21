import { Redis } from 'ioredis';
import { UPDATES_CHANNEL } from '../queue/queue.constants';

/** An incident changed (opened, suspects ranked, summary stored). */
export interface IncidentUpdate {
  type: 'incident' | 'suspects' | 'summary';
  repoId: string;
  incidentId: string;
  /** ISO time the worker published it. */
  at: string;
}

/** A webhook event finished processing in the worker. */
export interface EventUpdate {
  type: 'event';
  repoId: string;
  eventId: string;
  /** The X-GitHub-Delivery id, so a client can match the update to the webhook it sent. */
  deliveryId: string;
  at: string;
}

/** A dashboard update published by the worker on Redis pub/sub. */
export type Update = IncidentUpdate | EventUpdate;

const TYPES = new Set(['incident', 'suspects', 'summary']);
const ID = /^[1-9][0-9]{0,18}$/;
/** Same format the webhook endpoint accepts (webhooks/delivery-id.ts). */
const DELIVERY_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** Parses a pub/sub message. Returns null for anything malformed (it is dropped). */
export function parseUpdate(raw: string): Update | null {
  if (raw.length > 4096) return null;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof v !== 'object' || v === null) return null;
  const o = v as Record<string, unknown>;
  if (typeof o.repoId !== 'string' || !ID.test(o.repoId)) return null;
  const at = typeof o.at === 'string' && !Number.isNaN(Date.parse(o.at)) ? o.at : new Date().toISOString();
  if (o.type === 'event') {
    if (typeof o.eventId !== 'string' || !ID.test(o.eventId)) return null;
    if (typeof o.deliveryId !== 'string' || !DELIVERY_ID.test(o.deliveryId)) return null;
    return { type: 'event', repoId: o.repoId, eventId: o.eventId, deliveryId: o.deliveryId, at };
  }
  if (typeof o.type !== 'string' || !TYPES.has(o.type)) return null;
  if (typeof o.incidentId !== 'string' || !ID.test(o.incidentId)) return null;
  return { type: o.type as IncidentUpdate['type'], repoId: o.repoId, incidentId: o.incidentId, at };
}

/** Source of worker updates. Abstract class so tests can push updates directly. */
export abstract class UpdateSource {
  /** Starts delivering updates to `handler`. Returns a function that stops delivery. */
  abstract subscribe(handler: (update: Update) => void): () => void;
  abstract close(): Promise<void>;
}

/**
 * Redis pub/sub subscriber. Connects on the first subscribe() call, so an
 * API process that never serves a WebSocket never opens the connection.
 */
export class RedisUpdateSource extends UpdateSource {
  private redis: Redis | null = null;
  private readonly handlers = new Set<(u: Update) => void>();

  constructor(
    private readonly redisUrl: string,
    private readonly onError: (name: string) => void = () => undefined,
  ) {
    super();
  }

  subscribe(handler: (update: Update) => void): () => void {
    this.handlers.add(handler);
    if (!this.redis) {
      const redis = new Redis(this.redisUrl, { maxRetriesPerRequest: null, lazyConnect: false });
      // Error names only: messages can contain the Redis URL.
      redis.on('error', (err: unknown) => this.onError(err instanceof Error ? err.name : typeof err));
      redis.on('message', (_channel: string, message: string) => {
        const update = parseUpdate(message);
        if (!update) return;
        for (const h of this.handlers) h(update);
      });
      void redis.subscribe(UPDATES_CHANNEL).catch((err: unknown) =>
        this.onError(err instanceof Error ? err.name : typeof err),
      );
      this.redis = redis;
    }
    return () => this.handlers.delete(handler);
  }

  async close(): Promise<void> {
    this.handlers.clear();
    const redis = this.redis;
    this.redis = null;
    if (redis) await redis.quit().catch(() => redis.disconnect());
  }
}
