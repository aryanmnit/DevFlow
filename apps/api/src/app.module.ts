import { Module } from '@nestjs/common';
import { ConfigModule } from './config/config.module';
import { WebhooksModule } from './webhooks/webhooks.module';

@Module({
  imports: [ConfigModule, WebhooksModule],
})
export class AppModule {}
