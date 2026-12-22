import * as http from 'http';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { collectDefaultMetrics, Counter, Histogram, Registry } from 'prom-client';

export const WEBHOOK_ROUTE = '/webhooks/github';

/**
 * Prometheus metrics for the API. Labels are bounded: the route template (never
 * the raw URL), the method and the status code.
 */
export class ApiMetrics {
  readonly registry = new Registry();
  readonly httpDuration: Histogram<'method' | 'route' | 'status'>;
  readonly webhooks: Counter<'status'>;
  readonly errors: Counter<'component'>;

  constructor(opts: { defaultMetrics?: boolean } = {}) {
    if (opts.defaultMetrics ?? true) collectDefaultMetrics({ register: this.registry, prefix: 'devflow_api_' });
    this.httpDuration = new Histogram({
      name: 'devflow_http_request_duration_seconds',
      help: 'HTTP request latency by route template and status',
      labelNames: ['method', 'route', 'status'],
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
      registers: [this.registry],
    });
    this.webhooks = new Counter({
      name: 'devflow_webhooks_total',
      help: 'GitHub webhook requests by HTTP status (202 accepted, 200 duplicate, 401 bad signature, 429 rate limited, ...)',
      labelNames: ['status'],
      registers: [this.registry],
    });
    this.errors = new Counter({
      name: 'devflow_errors_total',
      help: 'Errors by component (http: 5xx responses; redis: pub/sub connection errors)',
      labelNames: ['component'],
      registers: [this.registry],
    });
  }

  /** Express middleware; install before everything else so 429s from the rate limiter are counted. */
  middleware(): RequestHandler {
    return (req: Request, res: Response, next: NextFunction) => {
      const end = this.httpDuration.startTimer();
      res.once('finish', () => {
        const route = routeOf(req);
        const status = String(res.statusCode);
        end({ method: req.method, route, status });
        if (route === WEBHOOK_ROUTE) this.webhooks.inc({ status });
        if (res.statusCode >= 500) this.errors.inc({ component: 'http' });
      });
      next();
    };
  }
}

/** The matched route template (`/incidents/:id`), the webhook path, or `unmatched`. */
function routeOf(req: Request): string {
  const path = (req.originalUrl ?? req.url ?? '').split('?')[0]!.replace(/\/+$/, '').toLowerCase();
  if (path === WEBHOOK_ROUTE) return WEBHOOK_ROUTE;
  const r = (req as Request & { route?: { path?: unknown } }).route;
  return typeof r?.path === 'string' ? r.path : 'unmatched';
}

/** A bare HTTP server answering GET /metrics from `registry`, 404 otherwise. */
export function createMetricsServer(registry: Registry): http.Server {
  return http.createServer((req, res) => {
    if (req.method !== 'GET' || (req.url ?? '').split('?')[0] !== '/metrics') {
      res.writeHead(404).end();
      return;
    }
    registry.metrics().then(
      (body) => res.writeHead(200, { 'Content-Type': registry.contentType }).end(body),
      () => res.writeHead(500).end(),
    );
  });
}
