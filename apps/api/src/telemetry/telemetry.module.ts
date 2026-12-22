import {
  Global,
  Inject,
  Injectable,
  Logger,
  Module,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import type { Server } from 'http';
import { APP_CONFIG, ConfigModule } from '../config/config.module';
import type { AppConfig } from '../config/env';
import { ApiMetrics, createMetricsServer } from './metrics';

/**
 * Serves Prometheus metrics on a separate port (METRICS_PORT, default 9464) at
 * GET /metrics. The main port's /metrics is the dashboard's metric series API.
 * METRICS_PORT=0 disables the listener; the counters still work.
 */
@Injectable()
export class MetricsListener implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger('Metrics');
  private server: Server | null = null;

  constructor(
    private readonly metrics: ApiMetrics,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (this.config.metricsPort === 0) return;
    const server = createMetricsServer(this.metrics.registry);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.config.metricsPort, this.config.metricsHost, () => resolve());
    });
    this.server = server;
    this.logger.log(`Prometheus metrics at http://${this.config.metricsHost}:${this.config.metricsPort}/metrics`);
  }

  async onApplicationShutdown(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

@Global()
@Module({
  imports: [ConfigModule],
  providers: [{ provide: ApiMetrics, useFactory: () => new ApiMetrics() }, MetricsListener],
  exports: [ApiMetrics],
})
export class TelemetryModule {}
