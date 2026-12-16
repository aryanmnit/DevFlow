import { Pool } from 'pg';
import { ConfigError, loadDetectorConfig } from './config';
import { bindServer, createServer } from './server';
import { PgMetricStore } from './store';

/** Error names only: messages can contain connection URLs. */
function errorName(err: unknown): string {
  return err instanceof Error ? err.name : typeof err;
}

async function main(): Promise<void> {
  let config;
  try {
    config = loadDetectorConfig(process.env);
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`${err.message}\n`);
      process.exit(1);
    }
    throw err;
  }
  const pool = new Pool({ connectionString: config.databaseUrl });
  pool.on('error', (err) => process.stderr.write(`level=error msg="postgres pool error" error=${errorName(err)}\n`));
  const server = createServer(new PgMetricStore(pool), config.options, (err) =>
    process.stderr.write(`level=error msg="detection failed" error=${errorName(err)}\n`),
  );
  const port = await bindServer(server, `${config.host}:${config.port}`);
  process.stdout.write(`level=info msg="detector listening" host=${config.host} port=${port}\n`);
  const shutdown = (): void => {
    server.tryShutdown(() => void pool.end().finally(() => process.exit(0)));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err: unknown) => {
  process.stderr.write(`level=error msg="detector startup failed" error=${errorName(err)}\n`);
  process.exit(1);
});
