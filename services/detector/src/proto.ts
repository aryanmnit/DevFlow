import * as path from 'path';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';

/** proto/detector.proto, resolved the same way from src/ (ts-jest) and dist/ (node). */
export const PROTO_PATH = path.resolve(__dirname, '..', 'proto', 'detector.proto');

export interface Timestamp {
  seconds: string; // int64 as string (longs: String)
  nanos: number;
}

export interface WireDetectRequest {
  serviceId: string;
  metric: string;
  from: Timestamp | null;
  to: Timestamp | null;
}

export interface WireEvidencePoint {
  time: Timestamp;
  value: number;
  score: number;
}

export interface WireAnomaly {
  score: number;
  serviceId: string;
  metric: string;
  onsetAt: Timestamp;
  endAt: Timestamp;
  baseline: number;
  observed: number;
  mad: number;
  scale: number;
  threshold: number;
  ongoing: boolean;
  evidence: {
    from: Timestamp;
    to: Timestamp;
    baselineFrom: Timestamp;
    points: WireEvidencePoint[];
  };
}

export interface WireDetectResponse {
  anomalies: WireAnomaly[];
  pointsProcessed: string;
}

export function toTimestamp(ms: number): Timestamp {
  const seconds = Math.floor(ms / 1000);
  return { seconds: String(seconds), nanos: Math.round((ms - seconds * 1000) * 1e6) };
}

export function fromTimestamp(ts: Timestamp | null | undefined): number | null {
  if (!ts) return null;
  const seconds = Number(ts.seconds);
  if (!Number.isFinite(seconds)) return null;
  return seconds * 1000 + Math.round((ts.nanos ?? 0) / 1e6);
}

export function loadDetectorService(): grpc.ServiceClientConstructor {
  const def = protoLoader.loadSync(PROTO_PATH, {
    keepCase: false,
    longs: String,
    enums: String,
    defaults: true,
    oneofs: true,
  });
  const pkg = grpc.loadPackageDefinition(def) as unknown as {
    devflow: { detector: { v1: { Detector: grpc.ServiceClientConstructor } } };
  };
  return pkg.devflow.detector.v1.Detector;
}
