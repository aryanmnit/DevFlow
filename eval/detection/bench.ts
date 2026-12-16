/**
 * Detector throughput in points processed per second.
 *
 *   node dist/detection/bench.js [--runs 5] [--no-grpc] [--no-write]
 *
 * 1. In-process: detect() over every service/metric series already loaded in
 *    memory (CPU only).
 * 2. gRPC: DetectAnomalies against the running detector at DETECTOR_URL
 *    (includes the TimescaleDB read, serialization and the network hop).
 * "Points processed" are the evaluated points; baseline history read before
 * the range start is not counted.
 */
import * as os from 'os';
import { DetectorClient, METRICS, PgMetricStore, detect, type Point } from '@devflow/detector';
import { Pool } from 'pg';
import { arg, detectorOptions, optionsTable, requireDatabaseUrl, writeSection } from './report';

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

const fmt = (n: number) => Math.round(n).toLocaleString('en-US');

async function main(): Promise<void> {
  const runs = Number(arg('--runs') ?? '5');
  if (!Number.isSafeInteger(runs) || runs < 1) throw new Error('--runs must be a positive integer');
  const useGrpc = !process.argv.includes('--no-grpc');
  const detectorUrl = process.env.DETECTOR_URL?.trim() || '127.0.0.1:50051';
  const opts = detectorOptions();

  const pool = new Pool({ connectionString: requireDatabaseUrl() });
  const store = new PgMetricStore(pool);
  let range: { min: Date; max: Date };
  const series: { serviceId: string; metric: string; points: Point[] }[] = [];
  try {
    const r = await pool.query<{ min: Date; max: Date }>('SELECT min(time), max(time) FROM metrics');
    if (!r.rows[0]?.min) throw new Error('metrics table is empty; load the simulator data first');
    range = r.rows[0];
    const services = await pool.query<{ id: string }>('SELECT id FROM services ORDER BY id');
    for (const { id } of services.rows) {
      for (const metric of METRICS) {
        series.push({ serviceId: String(id), metric, points: await store.readSeries(String(id), metric, range.min, range.max) });
      }
    }
  } finally {
    await pool.end();
  }
  const from = range.min.getTime();
  const to = range.max.getTime();
  const totalPoints = series.reduce((s, x) => s + x.points.length, 0);

  // Warm-up, then timed runs.
  for (const s of series) detect(s.points, from, to, opts);
  const inProc: number[] = [];
  for (let i = 0; i < runs; i++) {
    const t = process.hrtime.bigint();
    for (const s of series) detect(s.points, from, to, opts);
    inProc.push(totalPoints / (Number(process.hrtime.bigint() - t) / 1e9));
  }

  const grpcRates: number[] = [];
  let grpcPoints = 0;
  if (useGrpc) {
    const client = new DetectorClient(detectorUrl, 120_000);
    try {
      for (let i = 0; i <= runs; i++) {
        let points = 0;
        const t = process.hrtime.bigint();
        for (const s of series) {
          const res = await client.detectAnomalies({ serviceId: s.serviceId, metric: s.metric, from: range.min, to: range.max });
          points += res.pointsProcessed;
        }
        const rate = points / (Number(process.hrtime.bigint() - t) / 1e9);
        if (i > 0) grpcRates.push(rate); // run 0 is warm-up
        grpcPoints = points;
      }
    } finally {
      client.close();
    }
  }

  const cpu = os.cpus()[0]?.model.trim() ?? 'unknown CPU';
  const body = `## Detector throughput

Produced by \`eval/detection/bench.ts\` on ${new Date().toISOString().slice(0, 10)}.

- Data: the loaded simulator metrics (seed 42), ${series.length} series
  (${series.length / METRICS.length} services x ${METRICS.length} metrics), ${fmt(totalPoints)} points,
  ${range.min.toISOString()} to ${range.max.toISOString()}.
- Machine: ${cpu}, ${os.cpus().length} logical CPUs, Node ${process.version}, ${os.platform()}.
  TimescaleDB in Docker on the same machine.
- ${runs} timed runs after one warm-up; the median is reported.

| Mode | Points processed / s (median) | Min | Max |
|---|---:|---:|---:|
| In-process \`detect()\` (CPU only) | ${fmt(median(inProc))} | ${fmt(Math.min(...inProc))} | ${fmt(Math.max(...inProc))} |
${useGrpc ? `| gRPC \`DetectAnomalies\`, incl. DB read (${fmt(grpcPoints)} points/run) | ${fmt(median(grpcRates))} | ${fmt(Math.min(...grpcRates))} | ${fmt(Math.max(...grpcRates))} |` : '| gRPC | not run |  |  |'}

The rolling window keeps a sorted array (O(w) insert/remove) and computes MAD
in O(w) by merging the deviations on each side of the median, so cost per point
grows linearly with the window size.

Settings:

${optionsTable(opts)}`;

  console.log(body);
  if (!process.argv.includes('--no-write')) writeSection('detector-throughput', body);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? `${err.name}: ${err.message}` : 'benchmark failed');
  process.exit(1);
});
