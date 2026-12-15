import { Module } from '@nestjs/common';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { APP_CONFIG, ConfigModule } from '../config/config.module';
import type { AppConfig } from '../config/env';
import { BullMqEnqueuer, Enqueuer, type EventJobData } from './enqueuer';
import { EVENTS_QUEUE } from './queue.constants';

/**
 * Provides `Enqueuer`. The Redis connection and Queue are created inside the
 * factory, so tests that override `Enqueuer` never open a Redis connection.
 */
@Module({
  imports: [ConfigModule],
  providers: [
    {
      provide: Enqueuer,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig): Enqueuer => {
        // Fail fast when Redis is down instead of buffering commands (Req 2.6).
        const connection = new Redis(config.redisUrl, {
          enableOfflineQueue: false,
          maxRetriesPerRequest: 1,
        });
        const queue = new Queue<EventJobData>(EVENTS_QUEUE, { connection });
        return new BullMqEnqueuer(queue, connection, config.queueBackoffDelayMs);
      },
    },
  ],
  exports: [Enqueuer],
})
export class QueueModule {}
