import { Module } from '@nestjs/common';
import { ConfigModule } from './config/config.module';
import { DlqModule } from './dlq/dlq.module';
import { WebhooksModule } from './webhooks/webhooks.module';

@Module({
  imports: [ConfigModule, WebhooksModule, DlqModule],
})
export class AppModule {}
