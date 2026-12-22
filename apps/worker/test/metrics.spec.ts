import type { AddressInfo } from 'net';
import { createMetricsServer, WorkerMetrics } from '../src/metrics';
import { tracingEnabled } from '../src/tracing';

describe('WorkerMetrics', () => {
  it('samples queue depth per state at scrape time', async () => {
    const m = new WorkerMetrics({ defaultMetrics: false });
    let waiting = 3;
    m.watchQueue({ name: 'events', getJobCounts: async () => ({ waiting, active: 1, delayed: 0, failed: 2, prioritized: 0 }) });
    expect(await m.registry.metrics()).toContain('devflow_queue_jobs{queue="events",state="waiting"} 3');
    waiting = 0;
    const text = await m.registry.metrics();
    expect(text).toContain('devflow_queue_jobs{queue="events",state="waiting"} 0');
    expect(text).toContain('devflow_queue_jobs{queue="events",state="failed"} 2');
  });

  it('omits a queue whose counts cannot be read instead of reporting zero', async () => {
    const m = new WorkerMetrics({ defaultMetrics: false });
    m.watchQueue({ name: 'events', getJobCounts: async () => Promise.reject(new Error('redis down')) });
    expect(await m.registry.metrics()).not.toContain('devflow_queue_jobs{');
  });

  it('records processing latency, first-attempt wait and outcomes', async () => {
    const m = new WorkerMetrics({ defaultMetrics: false });
    m.observe('events', 'completed', { timestamp: 1000, processedOn: 1500, finishedOn: 1750 }, 1);
    m.observe('events', 'failed', { timestamp: 1000, processedOn: 9000, finishedOn: 9100 }, 2);
    const text = await m.registry.metrics();
    expect(text).toContain('devflow_jobs_total{queue="events",outcome="completed"} 1');
    expect(text).toContain('devflow_jobs_total{queue="events",outcome="failed"} 1');
    expect(text).toContain('devflow_job_duration_seconds_sum{queue="events",outcome="completed"} 0.25');
    // The retried attempt does not add a second wait sample.
    expect(text).toContain('devflow_job_wait_seconds_count{queue="events"} 1');
    expect(text).toContain('devflow_job_wait_seconds_sum{queue="events"} 0.5');
  });

  it('serves GET /metrics only', async () => {
    const m = new WorkerMetrics({ defaultMetrics: false });
    m.errors.inc({ kind: 'redis' });
    const server = createMetricsServer(m.registry);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const res = await fetch(`${url}/metrics`);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('devflow_errors_total{kind="redis"} 1');
      expect((await fetch(`${url}/`)).status).toBe(404);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('tracingEnabled', () => {
  it('is off unless an exporter is configured', () => {
    expect(tracingEnabled({})).toBe(false);
    expect(tracingEnabled({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://jaeger:4318' })).toBe(true);
    expect(tracingEnabled({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://jaeger:4318', OTEL_SDK_DISABLED: 'true' })).toBe(false);
  });
});
