import { createParamDecorator, type ExecutionContext, SetMetadata } from '@nestjs/common';
import type { AuthUser, Role } from './jwt';

export const IS_PUBLIC = 'devflow:isPublic';
export const ROLES_KEY = 'devflow:roles';
export const ALLOW_DLQ_TOKEN = 'devflow:allowDlqToken';

/** Skips authentication (the GitHub webhook and the health check). */
export const Public = () => SetMetadata(IS_PUBLIC, true);

/** Restricts a route to the given roles. */
export const Roles = (...roles: Role[]) => SetMetadata(ROLES_KEY, roles);

/**
 * Also accepts `Bearer <DLQ_ADMIN_TOKEN>` as an admin. Kept for existing
 * tooling until the admin token is removed.
 */
export const AllowDlqToken = () => SetMetadata(ALLOW_DLQ_TOKEN, true);

/** The authenticated caller set by JwtAuthGuard. */
export const CurrentUser = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): AuthUser =>
    ctx.switchToHttp().getRequest<{ user: AuthUser }>().user,
);
