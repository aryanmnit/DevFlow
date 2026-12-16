import * as grpc from '@grpc/grpc-js';
import { detect, type DetectOptions } from './detect';
import {
  fromTimestamp,
  loadDetectorService,
  toTimestamp,
  type WireAnomaly,
  type WireDetectRequest,
  type WireDetectResponse,
} from './proto';
import type { MetricStore } from './store';

export const METRICS = ['error_rate', 'latency_p95_ms'] as const;
/** Upper bound on one request's evaluated range, to bound the database read. */
export const MAX_RANGE_MS = 31 * 24 * 60 * 60_000;

export class InvalidRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidRequestError';
  }
}

/** Validates the request, reads the series plus its baseline history, and runs detection. */
export async function handleDetect(
  store: MetricStore,
  opts: DetectOptions,
  req: WireDetectRequest,
): Promise<WireDetectResponse> {
  const serviceId = String(req.serviceId ?? '');
  if (!/^[1-9]\d{0,18}$/.test(serviceId)) throw new InvalidRequestError('service_id must be a positive integer');
  if (!(METRICS as readonly string[]).includes(req.metric)) {
    throw new InvalidRequestError(`metric must be one of ${METRICS.join(', ')}`);
  }
  const from = fromTimestamp(req.from);
  const to = fromTimestamp(req.to);
  if (from === null || to === null) throw new InvalidRequestError('from and to are required');
  if (to < from) throw new InvalidRequestError('to must not be before from');
  if (to - from > MAX_RANGE_MS) throw new InvalidRequestError('range must be at most 31 days');

  const points = await store.readSeries(serviceId, req.metric, new Date(from - opts.windowMs), new Date(to));
  let evaluated = 0;
  for (const p of points) if (p.time >= from) evaluated++;
  const anomalies: WireAnomaly[] = detect(points, from, to, opts).map((a) => ({
    score: a.score,
    serviceId,
    metric: req.metric,
    onsetAt: toTimestamp(a.onsetAt),
    endAt: toTimestamp(a.endAt),
    baseline: a.baseline,
    observed: a.observed,
    mad: a.mad,
    scale: a.scale,
    threshold: opts.threshold,
    ongoing: a.ongoing,
    evidence: {
      from: toTimestamp(a.evidence.from),
      to: toTimestamp(a.evidence.to),
      baselineFrom: toTimestamp(a.evidence.baselineFrom),
      points: a.evidence.points.map((p) => ({ time: toTimestamp(p.time), value: p.value, score: p.score })),
    },
  }));
  return { anomalies, pointsProcessed: String(evaluated) };
}

export function createServer(store: MetricStore, opts: DetectOptions, onError?: (err: unknown) => void): grpc.Server {
  const server = new grpc.Server();
  const service = loadDetectorService();
  server.addService(service.service, {
    DetectAnomalies: (
      call: grpc.ServerUnaryCall<WireDetectRequest, WireDetectResponse>,
      callback: grpc.sendUnaryData<WireDetectResponse>,
    ) => {
      handleDetect(store, opts, call.request).then(
        (res) => callback(null, res),
        (err: unknown) => {
          if (err instanceof InvalidRequestError) {
            callback({ code: grpc.status.INVALID_ARGUMENT, details: err.message });
            return;
          }
          onError?.(err);
          // Internal details (SQL, connection info) are not sent to clients.
          callback({ code: grpc.status.INTERNAL, details: 'detection failed' });
        },
      );
    },
  });
  return server;
}

export function bindServer(server: grpc.Server, address: string): Promise<number> {
  return new Promise((resolve, reject) => {
    // Plaintext: intended for a private network or localhost (see README).
    server.bindAsync(address, grpc.ServerCredentials.createInsecure(), (err, port) => (err ? reject(err) : resolve(port)));
  });
}
