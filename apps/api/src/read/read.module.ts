import { Module } from '@nestjs/common';
import type { Pool } from 'pg';
import { DatabaseModule, PG_POOL } from '../database/database.module';
import { QueueModule } from '../queue/queue.module';
import { ReadController } from './read.controller';
import { PgReadStore, ReadStore } from './read-store';

@Module({
  imports: [DatabaseModule, QueueModule],
  controllers: [ReadController],
  providers: [
    {
      provide: ReadStore,
      inject: [PG_POOL],
      useFactory: (pool: Pool): ReadStore => new PgReadStore(pool),
    },
  ],
})
export class ReadModule {}
