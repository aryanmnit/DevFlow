import type { Queryable } from './repositories';
import type { Logger } from './logger';

/** Redis pub/sub channel read by the API's /stream WebSocket (apps/api queue.constants.ts). */
export const UPDATES_CHANNEL = 'devflow:updates';

export type UpdateType = 'incident' | 'suspects' | 'summary';

/** Notifies the dashboard that an incident changed. Never throws. */
export interface UpdateNotifier {
  notify(type: UpdateType, incidentId: string): void;
}

export interface Publisher {
  publish(channel: string, message: string): Promise<unknown>;
}

/**
 * Publishes {type, repoId, incidentId, at} on Redis pub/sub. The repository
 * is looked up from the incident so the API can route by subscription.
 * Best effort: a failure is logged (error name only) and dropped; the
 * dashboard also refetches on reconnect.
 */
export class RedisUpdateNotifier implements UpdateNotifier {
  constructor(
    private readonly redis: Publisher,
    private readonly db: Queryable,
    private readonly logger: Logger,
    private readonly now: () => Date = () => new Date(),
  ) {}

  notify(type: UpdateType, incidentId: string): void {
    void this.publish(type, incidentId).catch((err: unknown) =>
      this.logger.warn('update publish failed', { type, incidentId, error: err instanceof Error ? err.name : typeof err }),
    );
  }

  async publish(type: UpdateType, incidentId: string): Promise<void> {
    const { rows } = await this.db.query<{ repo_id: string }>(
      'SELECT s.repo_id FROM incidents i JOIN services s ON s.id = i.service_id WHERE i.id = $1',
      [incidentId],
    );
    const repoId = rows[0]?.repo_id;
    if (repoId === undefined) return;
    await this.redis.publish(
      UPDATES_CHANNEL,
      JSON.stringify({ type, repoId: String(repoId), incidentId: String(incidentId), at: this.now().toISOString() }),
    );
  }
}
