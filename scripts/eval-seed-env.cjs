// Helper for eval-seed.ps1. Run with: node --env-file=.env scripts/eval-seed-env.cjs <mode>
//   targets  prints the ports and the hosts/ports the host-side steps will connect to (JSON).
//   db-id    prints the system_identifier of the cluster DATABASE_URL reaches.
// Never prints credentials.
'use strict';
const path = require('path');

const e = process.env;
const mode = process.argv[2];

function hostPort(raw, defaultScheme) {
  if (!raw) return null;
  try {
    const u = new URL(raw.includes('://') ? raw : `${defaultScheme}://${raw}`);
    return { host: u.hostname, port: u.port, database: u.pathname.replace(/^\//, '') || null };
  } catch {
    return { host: 'unparseable', port: '', database: null };
  }
}

if (mode === 'targets') {
  const ports = {
    db: e.POSTGRES_PORT || '5432',
    redis: e.REDIS_PORT || '6379',
    detector: e.DETECTOR_PORT || '50051',
    api: e.API_PORT || '3000',
  };
  console.log(
    JSON.stringify({
      ports,
      database: hostPort(e.DATABASE_URL, 'postgres'),
      redis: hostPort(e.REDIS_URL, 'redis'),
      webhook: hostPort(e.WEBHOOK_URL || `http://localhost:${e.PORT || '3000'}/webhooks/github`, 'http'),
      detector: hostPort(e.DETECTOR_URL || `localhost:${ports.detector}`, 'grpc'),
    }),
  );
} else if (mode === 'db-id') {
  const { Pool } = require(require.resolve('pg', { paths: [path.join(__dirname, '..', 'eval')] }));
  const pool = new Pool({ connectionString: e.DATABASE_URL, connectionTimeoutMillis: 5000 });
  pool
    .query('SELECT system_identifier::text AS id FROM pg_control_system()')
    .then((r) => console.log(r.rows[0].id))
    .catch((err) => {
      console.error(`db-id: ${err.code || err.name}`);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
} else {
  console.error('usage: eval-seed-env.cjs targets|db-id');
  process.exitCode = 2;
}
