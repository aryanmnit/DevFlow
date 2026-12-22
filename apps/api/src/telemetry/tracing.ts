import { ExpressInstrumentation } from '@opentelemetry/instrumentation-express';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { IORedisInstrumentation } from '@opentelemetry/instrumentation-ioredis';
import { NestInstrumentation } from '@opentelemetry/instrumentation-nestjs-core';
import { PgInstrumentation } from '@opentelemetry/instrumentation-pg';
import { NodeSDK } from '@opentelemetry/sdk-node';

/**
 * Tracing is off unless an exporter is configured with the standard OTel variables:
 * OTEL_EXPORTER_OTLP_ENDPOINT / OTEL_EXPORTER_OTLP_TRACES_ENDPOINT (OTLP over HTTP), or
 * OTEL_TRACES_EXPORTER (otlp, console, none). OTEL_SDK_DISABLED=true always wins.
 */
export function tracingEnabled(env: NodeJS.ProcessEnv): boolean {
  if (env.OTEL_SDK_DISABLED?.trim().toLowerCase() === 'true') return false;
  return [env.OTEL_EXPORTER_OTLP_ENDPOINT, env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, env.OTEL_TRACES_EXPORTER].some(
    (v) => v !== undefined && v.trim() !== '' && v.trim() !== 'none',
  );
}

/**
 * Starts the OpenTelemetry SDK (traces only; metrics are served by prom-client).
 * Must run before express, pg and ioredis are loaded, hence src/instrument.ts.
 * Incoming webhook bodies and headers are not recorded: the HTTP instrumentation
 * only adds method, route, status and host attributes.
 */
export function startTracing(env: NodeJS.ProcessEnv = process.env): NodeSDK | null {
  if (!tracingEnabled(env)) return null;
  const sdk = new NodeSDK({
    serviceName: env.OTEL_SERVICE_NAME?.trim() || 'devflow-api',
    metricReaders: [],
    logRecordProcessors: [],
    instrumentations: [
      new HttpInstrumentation({
        // Health checks and Prometheus scrapes would drown out real traffic.
        ignoreIncomingRequestHook: (req) =>
          req.url === '/health' || String(req.headers['user-agent'] ?? '').startsWith('Prometheus/'),
      }),
      new ExpressInstrumentation(),
      new NestInstrumentation(),
      new PgInstrumentation(),
      new IORedisInstrumentation(),
    ],
  });
  sdk.start();
  return sdk;
}
