import { AccessStore } from './access-store';
import { AuthError, type AuthUser, verifyJwt } from './jwt';

export interface AuthenticatorOptions {
  jwtSecret: string;
  /** Accept tokens without `uid` (scripts/mint-dev-jwt.mjs). AUTH_DEV_TOKENS, default true. */
  devTokens: boolean;
}

/**
 * Turns a bearer token into the caller's current rights. For a GitHub login
 * session (`uid` claim) the role and repositories are read from the users and
 * memberships tables on every call, so a removed membership or demotion takes
 * effect on the next request. Throws AuthError for an invalid token, a
 * disabled dev token or a deleted user. Database errors propagate.
 */
export class Authenticator {
  constructor(
    private readonly access: AccessStore,
    private readonly opts: AuthenticatorOptions,
  ) {}

  async authenticate(token: string, nowMs: number = Date.now()): Promise<AuthUser> {
    const claims = verifyJwt(token, this.opts.jwtSecret, nowMs);
    return this.refresh(claims);
  }

  /** Re-reads the rights of an already verified caller (used by open WebSocket connections). */
  async refresh(user: AuthUser): Promise<AuthUser> {
    if (user.uid === null) {
      if (!this.opts.devTokens) throw new AuthError();
      return user;
    }
    const current = await this.access.access(user.uid);
    if (!current) throw new AuthError();
    return { ...user, role: current.role, repos: current.repos };
  }
}
