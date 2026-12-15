import type { Pool, PoolClient } from 'pg';
import type { NormalizedEvent } from './normalize';

export interface InsertResult {
  inserted: boolean;
}

/**
 * Persists normalized events. Abstract class (not an interface) so Nest can
 * inject it by class token and tests can bind an in-memory implementation.
 */
export abstract class EventStore {
  abstract insert(event: NormalizedEvent): Promise<InsertResult>;
}

const UPSERT_REPOSITORY_SQL = `INSERT INTO repositories (github_id, name)
VALUES ($1, $2)
ON CONFLICT (github_id) DO UPDATE SET name = EXCLUDED.name
RETURNING id`;

const INSERT_EVENT_SQL = `INSERT INTO events (delivery_id, type, repo_id, actor, occurred_at, payload)
VALUES ($1, $2, $3, $4, $5, $6::jsonb)
ON CONFLICT (delivery_id) DO NOTHING
RETURNING id`;

export class PgEventStore extends EventStore {
  constructor(private readonly pool: Pool) {
    super();
  }

  async insert(event: NormalizedEvent): Promise<InsertResult> {
    const client: PoolClient = await this.pool.connect();
    try {
      await client.query('BEGIN');

      let repoId: string | number | null = null;
      if (event.repository) {
        const repo = await client.query<{ id: string }>(UPSERT_REPOSITORY_SQL, [
          event.repository.githubId,
          event.repository.name,
        ]);
        repoId = repo.rows[0]?.id ?? null;
      }

      // payload is the parsed request body; `?? 'null'` keeps the NOT NULL
      // column satisfied if a caller ever passes undefined.
      const result = await client.query(INSERT_EVENT_SQL, [
        event.deliveryId,
        event.type,
        repoId,
        event.actor,
        event.occurredAt,
        JSON.stringify(event.payload) ?? 'null',
      ]);

      await client.query('COMMIT');
      return { inserted: result.rowCount === 1 };
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // A failed ROLLBACK must not mask the original error.
      }
      throw err;
    } finally {
      client.release();
    }
  }
}
