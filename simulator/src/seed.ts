import type { Pool, PoolClient } from 'pg';
import { loadServices, type ServicesFile } from './config';
import { createPool, fail } from './db';

/**
 * Upserts the repository and its services from services.yaml in one
 * transaction. Safe to re-run: every write uses ON CONFLICT. depends_on is
 * written in a second pass because it stores service ids.
 */
export async function seed(pool: Pool, config: ServicesFile): Promise<{ repoId: string; services: number }> {
  const client: PoolClient = await pool.connect();
  try {
    await client.query('BEGIN');
    const repo = await client.query<{ id: string }>(
      `INSERT INTO repositories (github_id, name) VALUES ($1, $2)
       ON CONFLICT (github_id) DO UPDATE SET name = EXCLUDED.name
       RETURNING id`,
      [config.repository.github_id, config.repository.full_name],
    );
    const repoId = repo.rows[0]!.id;
    for (const s of config.services) {
      await client.query(
        `INSERT INTO services (repo_id, name, path_patterns) VALUES ($1, $2, $3)
         ON CONFLICT (repo_id, name) DO UPDATE SET path_patterns = EXCLUDED.path_patterns`,
        [repoId, s.name, s.path_patterns],
      );
    }
    for (const s of config.services) {
      await client.query(
        `UPDATE services SET depends_on = ARRAY(
           SELECT id FROM services WHERE repo_id = $1 AND name = ANY($3::text[]) ORDER BY id
         )
         WHERE repo_id = $1 AND name = $2`,
        [repoId, s.name, s.depends_on],
      );
    }
    await client.query('COMMIT');
    return { repoId, services: config.services.length };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

if (require.main === module) {
  const pool = createPool();
  seed(pool, loadServices())
    .then((r) => console.log(`seeded repository id=${r.repoId} with ${r.services} services`))
    .catch(fail)
    .finally(() => pool.end());
}
