import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { isConnectionError } from '../webhooks/webhooks.service';
import { Authenticator } from './authenticator';
import { IS_PUBLIC, ROLES_KEY } from './decorators';
import { AuthError, type AuthUser, bearerToken, type Role } from './jwt';

type AuthedRequest = Request & { user?: AuthUser };

/**
 * Global guard: every route needs `Authorization: Bearer <JWT>` unless it is
 * marked @Public(). For GitHub login sessions the role and repository
 * memberships are re-read from the database on every request; every
 * repository-scoped handler filters by `req.user.repos`. The header and token
 * are never logged or echoed.
 */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly authenticator: Authenticator,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, targets)) return true;
    const req = context.switchToHttp().getRequest<AuthedRequest>();
    const token = bearerToken(req.headers.authorization);
    if (token === null) throw new UnauthorizedException('Missing bearer token');
    try {
      req.user = await this.authenticator.authenticate(token);
    } catch (err) {
      if (err instanceof AuthError) throw new UnauthorizedException(err.message);
      // Fixed message: the underlying error may contain connection details.
      if (isConnectionError(err)) throw new ServiceUnavailableException('Database unavailable');
      throw err;
    }
    return true;
  }
}

/** Global guard, runs after JwtAuthGuard: enforces @Roles(). */
@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const roles = this.reflector.getAllAndOverride<Role[] | undefined>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!roles || roles.length === 0) return true;
    const user = context.switchToHttp().getRequest<AuthedRequest>().user;
    if (!user || !roles.includes(user.role)) throw new ForbiddenException('Insufficient role');
    return true;
  }
}
