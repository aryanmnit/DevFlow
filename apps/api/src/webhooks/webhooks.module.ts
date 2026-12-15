import { Module } from '@nestjs/common';
import type { Pool } from 'pg';
import { DatabaseModule, PG_POOL } from '../database/database.module';
import { QueueModule } from '../queue/queue.module';
import { Clock, SystemClock } from './clock';
import { EventStore, PgEventStore } from './event-store';
import { WebhooksController } from './webhooks.controller';
import { WebhooksService } from './webhooks.service';

@Module({
  imports: [DatabaseModule, QueueModule],
  controllers: [WebhooksController],
  providers: [
    WebhooksService,
    {
      provide: EventStore,
      inject: [PG_POOL],
      useFactory: (pool: Pool): EventStore => new PgEventStore(pool),
    },
    { provide: Clock, useClass: SystemClock },
  ],
})
export class WebhooksModule {}
