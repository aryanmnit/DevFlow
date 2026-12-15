import type { Pool } from 'pg';
import { PgEventStore } from '../src/webhooks/event-store';
import type { NormalizedEvent } from '../src/webhooks/normalize';

interface Call {
  text: string;
  values?: unknown[];
}

/**
 * Minimal stand-in for pg.Pool/PoolClient that records queries. The real SQL
 * behaviour (conflicts, concurrency) is covered by the integration test (8.2).
 */
function stubPool(respond: (text: string) => { rowCount: number; rows: unknown[] } | Error) {
  const calls: Call[] = [];
  let released = 0;
  const client = {
    query: async (text: string, values?: unknown[]) => {
      calls.push({ text, values });
      const r = respond(text);
      if (r instanceof Error) throw r;
      return r;
    },
    release: () => {
      released += 1;
    },
  };
  const pool = { connect: async () => client } as unknown as Pool;
  return { pool, calls, released: () => released };
}

const ok = (rowCount: number, rows: unknown[] = []) => ({ rowCount, rows });

const baseEvent: NormalizedEvent = {
  deliveryId: 'd-1',
  type: 'push',
  actor: 'octocat',
  occurredAt: new Date('2024-01-01T00:00:00Z'),
  payload: { repository: { id: 42, full_name: 'o/r' }, n: 1 },
  repository: { githubId: 42, name: 'o/r' },
};

describe('PgEventStore', () => {
  it('upserts the repository and inserts the event in one transaction', async () => {
    const { pool, calls, released } = stubPool((text) =>
      text.includes('INSERT INTO repositories') ? ok(1, [{ id: '7' }]) : ok(text.includes('INSERT INTO events') ? 1 : 0),
    );

    await expect(new PgEventStore(pool).insert(baseEvent)).resolves.toEqual({ inserted: true });

    expect(calls.map((c) => c.text.split(/\s/)[0])).toEqual(['BEGIN', 'INSERT', 'INSERT', 'COMMIT']);
    expect(calls[1].values).toEqual([42, 'o/r']);
    expect(calls[2].text).toContain('ON CONFLICT (delivery_id) DO NOTHING');
    expect(calls[2].values).toEqual([
      'd-1',
      'push',
      '7',
      'octocat',
      baseEvent.occurredAt,
      JSON.stringify(baseEvent.payload),
    ]);
    expect(released()).toBe(1);
  });

  it('skips the repository upsert and stores NULL repo_id when repository is absent', async () => {
    const { pool, calls } = stubPool(() => ok(1));
    await new PgEventStore(pool).insert({ ...baseEvent, repository: null });

    expect(calls.some((c) => c.text.includes('repositories'))).toBe(false);
    expect(calls[1].values?.[2]).toBeNull();
  });

  it('returns inserted: false when the delivery ID conflicts', async () => {
    const { pool } = stubPool(() => ok(0));
    await expect(new PgEventStore(pool).insert({ ...baseEvent, repository: null })).resolves.toEqual({
      inserted: false,
    });
  });

  it('rolls back, releases, and rethrows the original error even if ROLLBACK fails', async () => {
    const original = new Error('insert failed');
    const { pool, calls, released } = stubPool((text) => {
      if (text.includes('INSERT INTO events')) return original;
      if (text === 'ROLLBACK') return new Error('rollback failed');
      return ok(1, [{ id: '7' }]);
    });

    await expect(new PgEventStore(pool).insert(baseEvent)).rejects.toBe(original);
    expect(calls.map((c) => c.text)).toContain('ROLLBACK');
    expect(calls.map((c) => c.text)).not.toContain('COMMIT');
    expect(released()).toBe(1);
  });
});
