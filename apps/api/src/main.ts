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
  // The dashboard calls the API from another origin. Auth is a bearer token, not cookies.
  app.enableCors({
    origin: config.corsOrigins,
    methods: ['GET', 'POST'],
    allowedHeaders: ['Authorization', 'Content-Type'],
    maxAge: 600,
  });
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
