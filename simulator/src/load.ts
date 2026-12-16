import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';
import type { Pool } from 'pg';
import { DATA_DIR, loadServices } from './config';
import { createPool, fail } from './db';

export const BATCH_SIZE = 5000;

const INSERT_SQL = `INSERT INTO metrics (time, service_id, name, value)
SELECT * FROM unnest($1::timestamptz[], $2::bigint[], $3::text[], $4::float8[])`;

/**
 * Loads metrics.csv into the metrics hypertable with multi-row inserts.
 * Service names are resolved to ids for the configured repository. Existing
 * rows for those services inside the file's time range are deleted first,
 * in the same transaction, so re-running the loader does not duplicate data.
 */
export async function loadMetrics(pool: Pool, file: string, repoGithubId: number): Promise<number> {
  const { rows } = await pool.query<{ id: string; name: string }>(
    `SELECT s.id, s.name FROM services s JOIN repositories r ON r.id = s.repo_id WHERE r.github_id = $1`,
    [repoGithubId],
  );
  const ids = new Map(rows.map((r) => [r.name, r.id]));
  if (ids.size === 0) throw new Error('no services found; run the seed script first');

  const batches: [string[], string[], string[], number[]][] = [];
  let cur: [string[], string[], string[], number[]] = [[], [], [], []];
  let min = '';
  let max = '';
  let header = true;
  const lines = readline.createInterface({ input: fs.createReadStream(file, 'utf8'), crlfDelay: Infinity });
  for await (const line of lines) {
    if (header) {
      if (line !== 'time,service,name,value') throw new Error('unexpected metrics.csv header');
      header = false;
      continue;
    }
    if (line.length === 0) continue;
    const [time, service, name, value] = line.split(',') as [string, string, string, string];
    const id = ids.get(service);
    if (id === undefined) throw new Error(`unknown service in metrics.csv: ${service}`);
    if (min === '' || time < min) min = time;
    if (time > max) max = time;
    cur[0].push(time);
    cur[1].push(id);
    cur[2].push(name);
    cur[3].push(Number(value));
    if (cur[0].length === BATCH_SIZE) {
      batches.push(cur);
      cur = [[], [], [], []];
    }
  }
  if (cur[0].length > 0) batches.push(cur);
  if (batches.length === 0) return 0;

  const client = await pool.connect();
  let total = 0;
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM metrics WHERE service_id = ANY($1::bigint[]) AND time BETWEEN $2 AND $3', [
      [...ids.values()],
      min,
      max,
    ]);
    for (const b of batches) {
      await client.query(INSERT_SQL, b);
      total += b[0].length;
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
  return total;
}

if (require.main === module) {
  const pool = createPool();
  const file = process.argv[2] ?? path.join(DATA_DIR, 'metrics.csv');
  loadMetrics(pool, file, loadServices().repository.github_id)
    .then((n) => console.log(`loaded ${n} metric rows`))
    .catch(fail)
    .finally(() => pool.end());
}
