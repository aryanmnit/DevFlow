import type { Pool } from 'pg';
import type { Role } from './jwt';

/** What a GitHub-login user may do right now, from the users and memberships tables. */
export interface Access {
  role: Role;
  /** repositories.id values from memberships. */
  repos: string[];
}

export interface LoginInput {
  githubId: number;
  /** GitHub ids of repositories the user can see on GitHub. */
  repoGithubIds: number[];
  /** True when GITHUB_ADMIN_IDS lists this user. */
  admin: boolean;
}

/**
 * The users and memberships tables. Abstract class so Nest can inject it by
 * class token and tests can bind an in-memory implementation.
 */
export abstract class AccessStore {
  /** The user's current role and repositories, or null when the user no longer exists. */
  abstract access(userId: string): Promise<Access | null>;
  /**
   * Upserts the user on login and replaces their memberships with the DevFlow
   * repositories they can see on GitHub. Returns users.id and the stored role.
   */
  abstract recordLogin(input: LoginInput): Promise<{ userId: string; role: Role }>;
}

/** users.role allows admin, member and viewer; member has no extra rights, so it maps to viewer. */
export function toRole(dbRole: string): Role {
  return dbRole === 'admin' ? 'admin' : 'viewer';
}

export class PgAccessStore extends AccessStore {
  constructor(private readonly pool: Pool) {
    super();
  }

  async access(userId: string): Promise<Access | null> {
    const { rows } = await this.pool.query<{ role: string; repos: string[] | null }>(
      `SELECT u.role, array_remove(array_agg(m.repo_id::text ORDER BY m.repo_id), NULL) AS repos
         FROM users u
         LEFT JOIN memberships m ON m.user_id = u.id
        WHERE u.id = $1
        GROUP BY u.id`,
      [userId],
    );
    const row = rows[0];
    return row ? { role: toRole(row.role), repos: row.repos ?? [] } : null;
  }

  async recordLogin(input: LoginInput): Promise<{ userId: string; role: Role }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // GITHUB_ADMIN_IDS only ever promotes; demote by removing the id and updating users.role.
      const user = await client.query<{ id: string; role: string }>(
        `INSERT INTO users (github_id, role) VALUES ($1, CASE WHEN $2 THEN 'admin' ELSE 'viewer' END)
         ON CONFLICT (github_id) DO UPDATE
           SET role = CASE WHEN $2 THEN 'admin' ELSE users.role END
         RETURNING id, role`,
        [input.githubId, input.admin],
      );
      const { id, role } = user.rows[0]!;
      // Only GitHub-derived rows are replaced; admin grants (source 'manual',
      // pnpm grant-membership) survive logins.
      await client.query(`DELETE FROM memberships WHERE user_id = $1 AND source = 'github'`, [id]);
      await client.query(
        `INSERT INTO memberships (user_id, repo_id, source)
         SELECT $1, r.id, 'github' FROM repositories r WHERE r.github_id = ANY($2::bigint[])
         ON CONFLICT (user_id, repo_id) DO NOTHING`,
        [id, input.repoGithubIds],
      );
      await client.query('COMMIT');
      return { userId: String(id), role: toRole(role) };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }
}
