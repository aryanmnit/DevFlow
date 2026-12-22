import { Module } from '@nestjs/common';
import { AuthModule } from './auth/auth.module';
import { ConfigModule } from './config/config.module';
import { DlqModule } from './dlq/dlq.module';
import { ReadModule } from './read/read.module';
import { StreamModule } from './stream/stream.module';
import { TelemetryModule } from './telemetry/telemetry.module';
import { WebhooksModule } from './webhooks/webhooks.module';

@Module({
  imports: [ConfigModule, TelemetryModule, AuthModule, WebhooksModule, DlqModule, ReadModule, StreamModule],
})
export class AppModule {}
