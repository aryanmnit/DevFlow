import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { configureApp } from './configure-app';
import { AppConfig, ConfigError, loadConfig } from './config/env';

export async function bootstrap(): Promise<void> {
  let config: AppConfig;
  try {
    config = loadConfig(process.env);
  } catch (err) {
    // ConfigError messages name the variable but never include its value.
    const message = err instanceof ConfigError ? err.message : 'Invalid configuration';
    console.error(message);
    process.exit(1);
  }

  const app = await NestFactory.create(AppModule, { bodyParser: false });
  configureApp(app);
  app.enableShutdownHooks();
  await app.listen(config.port);
}

if (require.main === module) {
  bootstrap().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : 'Failed to start');
    process.exit(1);
  });
}
