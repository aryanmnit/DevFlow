import { type ClaimResult, DeadLetterStore } from '../../src/dlq/dead-letter-store';

export interface DeadLetterRow {
  id: string;
  /** NULL when the event row was never stored. */
  eventId: string | null;
  /** Delivery ID of the referenced event; ignored when `eventId` is null. */
  deliveryId: string;
  replayedAt: Date | null;
  /** Repository of the event; null when unknown. */
  repoId?: string | null;
}

/**
 * Test double for DeadLetterStore. Mirrors PgDeadLetterStore: a claim sets
 * `replayedAt` only on an open row with an event; otherwise it reports why.
 */
export class InMemoryDeadLetterStore extends DeadLetterStore {
  readonly rows = new Map<string, DeadLetterRow>();
  /** Ids passed to `unclaim`, in call order. */
  readonly unclaimCalls: string[] = [];

  add(row: Omit<DeadLetterRow, 'replayedAt'> & { replayedAt?: Date | null }): void {
    this.rows.set(row.id, { replayedAt: null, ...row });
  }

  get(id: string): DeadLetterRow | undefined {
    const row = this.rows.get(id);
    return row ? { ...row } : undefined;
  }

  async claim(id: string, now: Date, repos: string[] | null = null): Promise<ClaimResult> {
    const row = this.rows.get(id);
    if (!row) return { status: 'not_found' };
    if (repos !== null && (row.repoId == null || !repos.includes(row.repoId))) return { status: 'not_found' };
    if (row.replayedAt !== null) return { status: 'already_replayed' };
    if (row.eventId === null) return { status: 'no_event' };
    row.replayedAt = now;
    return { status: 'claimed', deliveryId: row.deliveryId };
  }

  async unclaim(id: string): Promise<void> {
    this.unclaimCalls.push(id);
    const row = this.rows.get(id);
    if (row) row.replayedAt = null;
  }
}
