import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/env';
import { verifyAdminToken } from '../dlq/admin-token';
import { ALLOW_DLQ_TOKEN, IS_PUBLIC, ROLES_KEY } from './decorators';
import { AuthError, type AuthUser, bearerToken, type Role, verifyJwt } from './jwt';

type AuthedRequest = Request & { user?: AuthUser };

/**
 * Global guard: every route needs `Authorization: Bearer <JWT>` unless it is
 * marked @Public(). Routes marked @AllowDlqToken() also accept the DLQ admin
 * token. The header and token are never logged or echoed.
 */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, targets)) return true;
    const req = context.switchToHttp().getRequest<AuthedRequest>();
    const header = req.headers.authorization;
    if (
      this.reflector.getAllAndOverride<boolean>(ALLOW_DLQ_TOKEN, targets) &&
      verifyAdminToken(header, this.config.dlqAdminToken)
    ) {
      req.user = { sub: 'dlq-admin-token', role: 'admin', repos: null, exp: null };
      return true;
    }
    const token = bearerToken(header);
    if (token === null) throw new UnauthorizedException('Missing bearer token');
    try {
      req.user = verifyJwt(token, this.config.jwtSecret);
    } catch (err) {
      if (err instanceof AuthError) throw new UnauthorizedException(err.message);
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
