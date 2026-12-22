import type { Pool } from 'pg';

export type ClaimResult =
  | { status: 'claimed'; deliveryId: string }
  | { status: 'not_found' }
  | { status: 'already_replayed' }
  | { status: 'no_event' };

/**
 * Claims dead letters for replay. Abstract class (not an interface) so Nest
 * can inject it by class token and tests can bind an in-memory implementation.
 */
export abstract class DeadLetterStore {
  /**
   * Atomically marks an open dead letter as replayed at `now` and returns its event's delivery id.
   * A dead letter outside `repos` (null = every repository) is reported as not_found.
   */
  abstract claim(id: string, now: Date, repos: string[] | null): Promise<ClaimResult>;
  /** Reverts a claim so the dead letter is open again (used when the enqueue fails). */
  abstract unclaim(id: string): Promise<void>;
}

// Row locking makes exactly one concurrent UPDATE match (Req 7.12).
const CLAIM_SQL = `UPDATE dead_letters d SET replayed_at = $2
FROM events e
WHERE d.id = $1 AND d.replayed_at IS NULL AND d.event_id = e.id
  AND ($3::bigint[] IS NULL OR e.repo_id = ANY($3::bigint[]))
RETURNING e.delivery_id`;

const LOOKUP_SQL = `SELECT d.event_id, d.replayed_at, e.repo_id FROM dead_letters d
LEFT JOIN events e ON e.id = d.event_id WHERE d.id = $1`;

const UNCLAIM_SQL = `UPDATE dead_letters SET replayed_at = NULL WHERE id = $1`;

export class PgDeadLetterStore extends DeadLetterStore {
  constructor(private readonly pool: Pool) {
    super();
  }

  async claim(id: string, now: Date, repos: string[] | null): Promise<ClaimResult> {
    const claimed = await this.pool.query<{ delivery_id: string }>(CLAIM_SQL, [id, now, repos]);
    const row = claimed.rows[0];
    if (row) {
      return { status: 'claimed', deliveryId: row.delivery_id };
    }

    // Only reached when the UPDATE matched nothing: find out why.
    const lookup = await this.pool.query<{
      event_id: string | null;
      replayed_at: Date | null;
      repo_id: string | null;
    }>(LOOKUP_SQL, [id]);
    const existing = lookup.rows[0];
    if (!existing) return { status: 'not_found' };
    // Never reveal a dead letter in a repository the caller cannot read.
    if (repos !== null && (existing.repo_id === null || !repos.includes(String(existing.repo_id)))) {
      return { status: 'not_found' };
    }
    if (existing.replayed_at !== null) return { status: 'already_replayed' };
    // The foreign key on event_id means an open row with a non-null event_id
    // always matches the UPDATE, so reaching here implies event_id is NULL.
    return { status: 'no_event' };
  }

  async unclaim(id: string): Promise<void> {
    await this.pool.query(UNCLAIM_SQL, [id]);
  }
}
