import { Global, Module } from '@nestjs/common';
import { AppConfig, loadConfig } from './env';

/** Injection token for the validated {@link AppConfig}. */
export const APP_CONFIG = Symbol('APP_CONFIG');

/**
 * Global module exposing the validated AppConfig under {@link APP_CONFIG}.
 * `loadConfig` throws ConfigError during module init when required variables
 * are missing; main.ts is expected to catch it and exit(1).
 */
@Global()
@Module({
  providers: [
    {
      provide: APP_CONFIG,
      useFactory: (): AppConfig => loadConfig(process.env),
    },
  ],
  exports: [APP_CONFIG],
})
export class ConfigModule {}
