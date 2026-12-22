import {
  Inject,
  Injectable,
  Logger,
  Module,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import type { Server } from 'http';
import { Authenticator } from '../auth/authenticator';
import { APP_CONFIG, ConfigModule } from '../config/config.module';
import type { AppConfig } from '../config/env';
import { ApiMetrics } from '../telemetry/metrics';
import { StreamServer } from './stream-server';
import { RedisUpdateSource, UpdateSource } from './updates';

/** Attaches the /stream WebSocket endpoint to Nest's HTTP server. */
@Injectable()
export class StreamGateway implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger('Stream');
  readonly server: StreamServer;

  constructor(
    private readonly adapter: HttpAdapterHost,
    private readonly source: UpdateSource,
    authenticator: Authenticator,
    @Inject(APP_CONFIG) config: AppConfig,
  ) {
    this.server = new StreamServer(source, { authenticator, origins: config.corsOrigins });
  }

  onApplicationBootstrap(): void {
    this.server.attach(this.adapter.httpAdapter.getHttpServer() as Server);
    this.logger.log('WebSocket endpoint ready at /stream');
  }

  async onApplicationShutdown(): Promise<void> {
    await this.server.close();
    await this.source.close();
  }
}

@Module({
  imports: [ConfigModule],
  providers: [
    {
      provide: UpdateSource,
      inject: [APP_CONFIG, ApiMetrics],
      useFactory: (config: AppConfig, metrics: ApiMetrics): UpdateSource => {
        const logger = new Logger('Stream');
        return new RedisUpdateSource(config.redisUrl, (name) => {
          metrics.errors.inc({ component: 'redis' });
          logger.error(`redis error=${name}`);
        });
      },
    },
    StreamGateway,
  ],
})
export class StreamModule {}
