import { Global, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import type { Pool } from 'pg';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/env';
import { DatabaseModule, PG_POOL } from '../database/database.module';
import { AccessStore, PgAccessStore } from './access-store';
import { AuthController } from './auth.controller';
import { Authenticator } from './authenticator';
import { GitHubClient, HttpGitHubClient } from './github-client';
import { JwtAuthGuard, RolesGuard } from './guards';

/**
 * Authentication: the GitHub OAuth login, the Authenticator shared with the
 * WebSocket, and the global guards (authentication, then roles).
 */
@Global()
@Module({
  imports: [DatabaseModule],
  controllers: [AuthController],
  providers: [
    { provide: AccessStore, inject: [PG_POOL], useFactory: (pool: Pool) => new PgAccessStore(pool) },
    {
      provide: Authenticator,
      inject: [AccessStore, APP_CONFIG],
      useFactory: (store: AccessStore, config: AppConfig) =>
        new Authenticator(store, { jwtSecret: config.jwtSecret, devTokens: config.devTokens }),
    },
    {
      provide: GitHubClient,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) =>
        new HttpGitHubClient(config.githubOAuth?.clientId ?? '', config.githubOAuth?.clientSecret ?? ''),
    },
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
  ],
  exports: [Authenticator, AccessStore],
})
export class AuthModule {}
