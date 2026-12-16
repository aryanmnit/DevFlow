import { Pool } from 'pg';

export function createPool(): Pool {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('DATABASE_URL is required');
    process.exit(1);
  }
  return new Pool({ connectionString: url });
}

/** Prints a failure without connection details, then exits non-zero. */
export function fail(err: unknown): never {
  const code = (err as { code?: unknown })?.code;
  const message = err instanceof Error ? err.message : 'failed';
  console.error(typeof code === 'string' ? `${message} (${code})` : message);
  process.exit(1);
}
