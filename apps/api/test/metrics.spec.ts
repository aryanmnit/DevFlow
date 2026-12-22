import type { AddressInfo } from 'net';
import request from 'supertest';
import { ApiMetrics, createMetricsServer } from '../src/telemetry/metrics';
import { tracingEnabled } from '../src/telemetry/tracing';
import { computeSignature } from '../src/webhooks/signature';
import { createTestApp, token, type TestApp } from './support/test-app';

const SECRET = 'test-webhook-secret';

describe('API Prometheus metrics', () => {
  let t: TestApp;
  let metrics: ApiMetrics;

  beforeAll(async () => {
    t = await createTestApp({ webhookRateLimit: 2 });
    metrics = t.app.get(ApiMetrics);
  });

  afterAll(async () => {
    await t.app.close();
  });

  const webhook = (deliveryId: string, signature?: string) => {
    const body = JSON.stringify({ zen: 'hi' });
    return request(t.app.getHttpServer())
      .post('/webhooks/github')
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'ping')
      .set('X-GitHub-Delivery', deliveryId)
      .set('X-Hub-Signature-256', signature ?? computeSignature(Buffer.from(body), SECRET))
      .send(body);
  };

  it('counts webhooks by status, including rate-limited ones', async () => {
    expect((await webhook('d-1')).status).toBe(202);
    expect((await webhook('d-2', 'sha256=00')).status).toBe(401);
    expect((await webhook('d-3')).status).toBe(429);
    const text = await metrics.registry.metrics();
    expect(text).toContain('devflow_webhooks_total{status="202"} 1');
    expect(text).toContain('devflow_webhooks_total{status="401"} 1');
    expect(text).toContain('devflow_webhooks_total{status="429"} 1');
  });

  it('labels HTTP latency by route template, never the raw path', async () => {
    await request(t.app.getHttpServer()).get('/incidents/12345').set('Authorization', `Bearer ${token()}`);
    await request(t.app.getHttpServer()).get('/no/such/path/999');
    const text = await metrics.registry.metrics();
    expect(text).toMatch(/devflow_http_request_duration_seconds_count\{method="GET",route="\/incidents\/:id",status="404"\} 1/);
    expect(text).toMatch(/route="unmatched",status="404"/);
    expect(text).not.toContain('12345');
    expect(text).not.toContain('999');
  });

  it('serves the registry at GET /metrics only', async () => {
    const m = new ApiMetrics({ defaultMetrics: false });
    m.errors.inc({ component: 'http' });
    const server = createMetricsServer(m.registry);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const ok = await fetch(`${url}/metrics`);
      expect(ok.status).toBe(200);
      expect(ok.headers.get('content-type')).toContain('text/plain');
      expect(await ok.text()).toContain('devflow_errors_total{component="http"} 1');
      expect((await fetch(`${url}/other`)).status).toBe(404);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('tracingEnabled', () => {
  it('is off by default and on when an exporter is configured', () => {
    expect(tracingEnabled({})).toBe(false);
    expect(tracingEnabled({ OTEL_TRACES_EXPORTER: 'none' })).toBe(false);
    expect(tracingEnabled({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318' })).toBe(true);
    expect(tracingEnabled({ OTEL_TRACES_EXPORTER: 'console' })).toBe(true);
    expect(tracingEnabled({ OTEL_TRACES_EXPORTER: 'console', OTEL_SDK_DISABLED: 'true' })).toBe(false);
  });
});
