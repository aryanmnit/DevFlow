import { Pool } from 'pg';
import {
  PgDeadLetterRepository,
  PgDeploymentRepository,
  PgEventRepository,
  type Queryable,
} from '../src/repositories';
import {
  InMemoryDeadLetterRepository,
  InMemoryDeploymentRepository,
  InMemoryEventRepository,
} from './fakes/in-memory-repositories';

/** Records queries and returns canned rows; no database involved. */
class RecordingDb implements Queryable {
  calls: { text: string; values?: unknown[] }[] = [];
  constructor(private readonly rows: Record<string, unknown>[] = []) {}
  async query<R extends Record<string, unknown>>(text: string, values?: unknown[]) {
    this.calls.push({ text, values });
    return { rows: this.rows as R[] };
  }
}

describe('Pg repositories', () => {
  it('pg.Pool satisfies Queryable without connecting', async () => {
    const pool = new Pool({ connectionString: 'postgres://localhost:1/none' });
    const db: Queryable = pool;
    expect(db).toBeDefined();
    await pool.end();
  });

  it('PgEventRepository maps the row and passes the delivery ID as a parameter', async () => {
    const occurredAt = new Date('2026-01-01T00:00:00Z');
    const db = new RecordingDb([
      { id: '7', delivery_id: 'd-1', type: 'deployment', occurred_at: occurredAt, payload: { a: 1 } },
    ]);
    const event = await new PgEventRepository(db).findByDeliveryId("d-1'; DROP TABLE events;--");
    expect(event).toEqual({ id: '7', deliveryId: 'd-1', type: 'deployment', occurredAt, payload: { a: 1 } });
    expect(db.calls[0].text).toContain('WHERE delivery_id = $1');
    expect(db.calls[0].text).not.toContain('DROP');
    expect(db.calls[0].values).toEqual(["d-1'; DROP TABLE events;--"]);
  });

  it('PgEventRepository returns null when no row matches', async () => {
    expect(await new PgEventRepository(new RecordingDb()).findByDeliveryId('x')).toBeNull();
  });

  it('PgDeploymentRepository uses ON CONFLICT (event_id) DO NOTHING', async () => {
    const db = new RecordingDb();
    const startedAt = new Date('2026-01-01T00:00:00Z');
    await new PgDeploymentRepository(db).insertIfAbsent({
      eventId: '7', sha: 'abc', status: 'created', startedAt, serviceId: null, finishedAt: null,
    });
    expect(db.calls[0].text).toMatch(/ON CONFLICT \(event_id\) DO NOTHING/);
    expect(db.calls[0].values).toEqual(['7', 'abc', startedAt]);
  });

  it('PgDeadLetterRepository uses the partial-index conflict target and maps results', async () => {
    const failedAt = new Date('2026-01-01T00:00:00Z');
    const input = { deliveryId: 'd-1', error: 'boom', attempts: 5, failedAt };

    const inserted = new RecordingDb([{ id: '3', event_id: '7' }]);
    expect(await new PgDeadLetterRepository(inserted).insertOpen(input)).toEqual({ id: '3', eventId: '7' });
    expect(inserted.calls[0].text).toMatch(/ON CONFLICT \(event_id\) WHERE replayed_at IS NULL DO NOTHING/);
    expect(inserted.calls[0].text).toMatch(/RETURNING id, event_id/);
    expect(inserted.calls[0].values).toEqual(['d-1', 'boom', 5, failedAt]);

    const noEvent = new RecordingDb([{ id: '4', event_id: null }]);
    expect(await new PgDeadLetterRepository(noEvent).insertOpen(input)).toEqual({ id: '4', eventId: null });

    expect(await new PgDeadLetterRepository(new RecordingDb()).insertOpen(input)).toBeNull();
  });
});

describe('in-memory fakes', () => {
  const event = { id: '1', deliveryId: 'd-1', type: 'deployment', occurredAt: new Date(0), payload: {} };

  it('deployment fake keeps the first row per event_id', async () => {
    const repo = new InMemoryDeploymentRepository();
    const row = { eventId: '1', sha: 'a', status: 'created' as const, startedAt: new Date(0), serviceId: null, finishedAt: null };
    await repo.insertIfAbsent(row);
    await repo.insertIfAbsent({ ...row, sha: 'b' });
    expect(repo.size).toBe(1);
    expect(repo.get('1')?.sha).toBe('a');
  });

  it('dead-letter fake allows one open row per event, a new one after replay, and many NULL rows', async () => {
    const events = new InMemoryEventRepository();
    events.add(event);
    const repo = new InMemoryDeadLetterRepository(events);
    const input = { deliveryId: 'd-1', error: 'e', attempts: 1, failedAt: new Date(0) };

    const first = await repo.insertOpen(input);
    expect(first).toEqual({ id: '1', eventId: '1' });
    expect(await repo.insertOpen(input)).toBeNull();

    expect(repo.markReplayed(first!.id, new Date(1))).toBe(true);
    expect(repo.markReplayed(first!.id, new Date(2))).toBe(false);
    expect(await repo.insertOpen(input)).toEqual({ id: '2', eventId: '1' });
    expect(repo.open()).toHaveLength(1);

    const missing = { ...input, deliveryId: 'missing' };
    expect((await repo.insertOpen(missing))?.eventId).toBeNull();
    expect((await repo.insertOpen(missing))?.eventId).toBeNull();
    expect(repo.all()).toHaveLength(4);
  });
});
