import {
  CanActivate,
  ExecutionContext,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request } from 'express';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/env';
import { verifyAdminToken } from './admin-token';

/**
 * Rejects requests whose `Authorization` header is not `Bearer <DLQ_ADMIN_TOKEN>`
 * with 401. Runs before the handler, so no state changes on failure.
 * Never logs the header value or the token (Req 7.14).
 */
@Injectable()
export class AdminTokenGuard implements CanActivate {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<Request>();
    const header = req.headers.authorization;
    if (!verifyAdminToken(header, this.config.dlqAdminToken)) {
      throw new UnauthorizedException('Invalid admin token');
    }
    return true;
  }
}
