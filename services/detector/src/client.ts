import * as grpc from '@grpc/grpc-js';
import { fromTimestamp, loadDetectorService, toTimestamp, type WireAnomaly, type WireDetectResponse } from './proto';

export interface DetectRequest {
  serviceId: string;
  metric: string;
  from: Date;
  to: Date;
}

/** An anomaly with timestamps as epoch ms. */
export interface Anomaly {
  score: number;
  serviceId: string;
  metric: string;
  onsetAt: number;
  endAt: number;
  baseline: number;
  observed: number;
  mad: number;
  scale: number;
  threshold: number;
  ongoing: boolean;
  evidence: {
    from: number;
    to: number;
    baselineFrom: number;
    points: { time: number; value: number; score: number }[];
  };
}

export interface DetectResult {
  anomalies: Anomaly[];
  pointsProcessed: number;
}

function ms(ts: Parameters<typeof fromTimestamp>[0]): number {
  const v = fromTimestamp(ts);
  if (v === null) throw new Error('detector response is missing a timestamp');
  return v;
}

function fromWire(a: WireAnomaly): Anomaly {
  return {
    score: a.score,
    serviceId: a.serviceId,
    metric: a.metric,
    onsetAt: ms(a.onsetAt),
    endAt: ms(a.endAt),
    baseline: a.baseline,
    observed: a.observed,
    mad: a.mad,
    scale: a.scale,
    threshold: a.threshold,
    ongoing: a.ongoing,
    evidence: {
      from: ms(a.evidence.from),
      to: ms(a.evidence.to),
      baselineFrom: ms(a.evidence.baselineFrom),
      points: a.evidence.points.map((p) => ({ time: ms(p.time), value: p.value, score: p.score })),
    },
  };
}

/** Thin promise wrapper over the generated Detector client. */
export class DetectorClient {
  private readonly client: grpc.Client & {
    DetectAnomalies: (
      req: unknown,
      opts: grpc.CallOptions,
      cb: (err: grpc.ServiceError | null, res: WireDetectResponse) => void,
    ) => void;
  };

  constructor(
    address: string,
    private readonly timeoutMs = 30_000,
  ) {
    const Service = loadDetectorService();
    this.client = new Service(address, grpc.credentials.createInsecure()) as unknown as typeof this.client;
  }

  detectAnomalies(req: DetectRequest): Promise<DetectResult> {
    return new Promise((resolve, reject) => {
      this.client.DetectAnomalies(
        {
          serviceId: req.serviceId,
          metric: req.metric,
          from: toTimestamp(req.from.getTime()),
          to: toTimestamp(req.to.getTime()),
        },
        { deadline: Date.now() + this.timeoutMs },
        (err, res) => {
          if (err) reject(err);
          else resolve({ anomalies: res.anomalies.map(fromWire), pointsProcessed: Number(res.pointsProcessed) });
        },
      );
    });
  }

  close(): void {
    this.client.close();
  }
}
