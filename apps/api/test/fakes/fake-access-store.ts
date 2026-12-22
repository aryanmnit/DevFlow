import { type Access, AccessStore, type LoginInput } from '../../src/auth/access-store';
import type { Role } from '../../src/auth/jwt';

/**
 * In-memory users and memberships. `repoIdsByGithubId` maps repositories.github_id
 * to repositories.id, like the repositories table.
 */
export class FakeAccessStore extends AccessStore {
  readonly users = new Map<string, { githubId: number; role: Role; repos: string[] }>();
  readonly logins: LoginInput[] = [];
  repoIdsByGithubId = new Map<number, string>([
    [900001, '1'],
    [900002, '2'],
  ]);
  failWith: Error | null = null;
  private nextId = 100;

  setUser(userId: string, role: Role, repos: string[], githubId = Number(userId) + 5000): void {
    this.users.set(userId, { githubId, role, repos });
  }

  async access(userId: string): Promise<Access | null> {
    if (this.failWith) throw this.failWith;
    const u = this.users.get(userId);
    return u ? { role: u.role, repos: [...u.repos] } : null;
  }

  async recordLogin(input: LoginInput): Promise<{ userId: string; role: Role }> {
    if (this.failWith) throw this.failWith;
    this.logins.push(input);
    let id = [...this.users].find(([, u]) => u.githubId === input.githubId)?.[0];
    const existing = id ? this.users.get(id)! : null;
    id ??= String(this.nextId++);
    const role: Role = input.admin ? 'admin' : (existing?.role ?? 'viewer');
    const repos = input.repoGithubIds.map((g) => this.repoIdsByGithubId.get(g)).filter((r): r is string => r !== undefined);
    this.users.set(id, { githubId: input.githubId, role, repos });
    return { userId: id, role };
  }
}
