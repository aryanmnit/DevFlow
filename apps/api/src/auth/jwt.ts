import jwt from 'jsonwebtoken';

export const ROLES = ['admin', 'viewer'] as const;
export type Role = (typeof ROLES)[number];

/** The authenticated caller, attached to the request as `req.user`. */
export interface AuthUser {
  sub: string;
  role: Role;
  /** Repository ids the caller may read; null means every repository. */
  repos: string[] | null;
  /** Expiry in epoch seconds; null for the DLQ admin token. */
  exp: number | null;
}

/** Raised for any token problem. The message is fixed and never contains the token. */
export class AuthError extends Error {
  constructor() {
    super('Invalid or expired token');
    this.name = 'AuthError';
  }
}

const REPO_ID = /^[1-9][0-9]{0,18}$/;
const MAX_REPOS = 1000;

export const BEARER = 'Bearer ';

/** Returns the token from an `Authorization: Bearer <token>` header, or null. */
export function bearerToken(header: string | undefined): string | null {
  if (typeof header !== 'string' || !header.startsWith(BEARER)) return null;
  const token = header.slice(BEARER.length).trim();
  return token.length > 0 ? token : null;
}

/**
 * Verifies an HS256 JWT and returns its claims. Requires `sub`, `role`
 * (admin or viewer) and `exp`; `repos` is optional (list of repository ids).
 * Throws AuthError for anything else, including other algorithms.
 */
export function verifyJwt(token: string, secret: string, nowMs: number = Date.now()): AuthUser {
  let payload: unknown;
  try {
    payload = jwt.verify(token, secret, {
      algorithms: ['HS256'],
      clockTimestamp: Math.floor(nowMs / 1000),
    });
  } catch {
    throw new AuthError();
  }
  if (typeof payload !== 'object' || payload === null) throw new AuthError();
  const p = payload as Record<string, unknown>;
  if (typeof p.sub !== 'string' || p.sub.length === 0 || p.sub.length > 200) throw new AuthError();
  if (typeof p.role !== 'string' || !(ROLES as readonly string[]).includes(p.role)) throw new AuthError();
  if (typeof p.exp !== 'number') throw new AuthError();
  let repos: string[] | null = null;
  if (p.repos !== undefined) {
    if (
      !Array.isArray(p.repos) ||
      p.repos.length > MAX_REPOS ||
      !p.repos.every((r) => typeof r === 'string' && REPO_ID.test(r))
    ) {
      throw new AuthError();
    }
    repos = [...(p.repos as string[])];
  }
  return { sub: p.sub, role: p.role as Role, repos, exp: p.exp };
}

/** True when the caller may read the repository. */
export function canAccessRepo(user: Pick<AuthUser, 'repos'>, repoId: string): boolean {
  return user.repos === null || user.repos.includes(repoId);
}
