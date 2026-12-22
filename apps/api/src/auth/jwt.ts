import jwt from 'jsonwebtoken';

export const ROLES = ['admin', 'viewer'] as const;
export type Role = (typeof ROLES)[number];

/** The authenticated caller, attached to the request as `req.user`. */
export interface AuthUser {
  sub: string;
  role: Role;
  /** Repository ids (repositories.id) the caller may read; null means every repository. */
  repos: string[] | null;
  /** Expiry in epoch seconds. */
  exp: number | null;
  /**
   * users.id for a GitHub login session; role and repos then come from the
   * users and memberships tables on every request. Null for a dev token
   * (scripts/mint-dev-jwt.mjs), whose claims are used as they are.
   */
  uid: string | null;
}

/** Raised for any token problem. The message is fixed and never contains the token. */
export class AuthError extends Error {
  constructor() {
    super('Invalid or expired token');
    this.name = 'AuthError';
  }
}

const ID = /^[1-9][0-9]{0,18}$/;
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
 * (admin or viewer) and `exp`; `repos` (list of repository ids) and `uid`
 * (users.id) are optional. Throws AuthError for anything else, including other algorithms.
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
      !p.repos.every((r) => typeof r === 'string' && ID.test(r))
    ) {
      throw new AuthError();
    }
    repos = [...(p.repos as string[])];
  }
  let uid: string | null = null;
  if (p.uid !== undefined) {
    if (typeof p.uid !== 'string' || !ID.test(p.uid)) throw new AuthError();
    uid = p.uid;
  }
  return { sub: p.sub, role: p.role as Role, repos, exp: p.exp, uid };
}

/** Lifetime of a session JWT issued after a GitHub login. */
export const SESSION_TTL_SECONDS = 8 * 60 * 60;

/** Signs a session JWT for a GitHub login. Role and repos are not trusted from it; see AuthUser.uid. */
export function signSessionJwt(
  claims: { uid: string; login: string; role: Role },
  secret: string,
  nowMs: number = Date.now(),
): string {
  const iat = Math.floor(nowMs / 1000);
  return jwt.sign(
    { sub: `github:${claims.login}`, uid: claims.uid, role: claims.role, iat, exp: iat + SESSION_TTL_SECONDS },
    secret,
    { algorithm: 'HS256' },
  );
}

/** True when the caller may read the repository. */
export function canAccessRepo(user: Pick<AuthUser, 'repos'>, repoId: string): boolean {
  return user.repos === null || user.repos.includes(repoId);
}
