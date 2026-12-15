import { Module } from '@nestjs/common';
import type { Pool } from 'pg';
import { DatabaseModule, PG_POOL } from '../database/database.module';
import { QueueModule } from '../queue/queue.module';
import { Clock, SystemClock } from '../webhooks/clock';
import { AdminTokenGuard } from './admin-token.guard';
import { DeadLetterStore, PgDeadLetterStore } from './dead-letter-store';
import { DlqController } from './dlq.controller';
import { DlqService } from './dlq.service';

@Module({
  imports: [DatabaseModule, QueueModule],
  controllers: [DlqController],
  providers: [
    DlqService,
    AdminTokenGuard,
    {
      provide: DeadLetterStore,
      inject: [PG_POOL],
      useFactory: (pool: Pool): DeadLetterStore => new PgDeadLetterStore(pool),
    },
    { provide: Clock, useClass: SystemClock },
  ],
})
export class DlqModule {}
