import type { Fault, MetricName } from './fault-injector';
import type { Rng } from './rng';

export const RESOLUTION_MS = 15_000;

/** Normal-operation profile for one service. */
export interface ServiceProfile {
  rps: number;
  errorRate: number;
  latencyMs: number;
}

export const PROFILES: Record<string, ServiceProfile> = {
  payment: { rps: 40, errorRate: 0.004, latencyMs: 180 },
  user: { rps: 80, errorRate: 0.002, latencyMs: 90 },
  order: { rps: 30, errorRate: 0.003, latencyMs: 220 },
  database: { rps: 200, errorRate: 0.001, latencyMs: 25 },
};

/** Daily traffic shape: trough near 02:00 UTC, peak near 14:00 UTC (0.55x to 1.45x). */
export function trafficFactor(t: number): number {
  const hour = (t % 86_400_000) / 3_600_000;
  return 1 + 0.45 * Math.sin((2 * Math.PI * (hour - 8)) / 24);
}

/** 0 before onset, ramps to 1, holds, then ramps back to 0 after `end`. */
export function intensity(f: Fault, t: number): number {
  if (t < f.onset) return 0;
  if (t < f.onset + f.rampMs) return (t - f.onset) / f.rampMs;
  if (t < f.end) return 1;
  if (t < f.end + f.recoverMs) return 1 - (t - f.end) / f.recoverMs;
  return 0;
}

/** Noise-free error rate and latency for a service at time t, with faults applied. */
export function expectedValues(
  service: string,
  t: number,
  faults: readonly Fault[],
): { errorRate: number; latencyMs: number } {
  const p = PROFILES[service];
  if (!p) throw new Error(`no metrics profile for service ${service}`);
  const traffic = trafficFactor(t);
  let errorRate = p.errorRate * (1 + 0.3 * (traffic - 1));
  let latencyMs = p.latencyMs * (1 + 0.3 * (traffic - 1));
  for (const f of faults) {
    if (f.service !== service) continue;
    const k = intensity(f, t);
    if (k === 0) continue;
    if (f.metric === 'error_rate') errorRate += k * Math.max(0, f.target - errorRate);
    else latencyMs *= 1 + k * (f.target - 1);
  }
  return { errorRate, latencyMs };
}

export interface MetricRow {
  time: number;
  service: string;
  name: MetricName;
  value: number;
}

/**
 * Emits error_rate and latency_p95_ms for every service every 15 s.
 * Error counts follow a normal approximation of a binomial over the tick's
 * requests, so low-traffic hours are noisier. Latency has log-normal noise.
 * Rare one-point blips (GC pauses, client retries) are not labeled faults.
 */
export function generateMetrics(
  rng: Rng,
  services: readonly string[],
  start: number,
  end: number,
  faults: readonly Fault[],
  onRow: (row: MetricRow) => void,
): void {
  for (let t = start; t < end; t += RESOLUTION_MS) {
    for (const service of services) {
      const p = PROFILES[service] as ServiceProfile;
      const { errorRate, latencyMs } = expectedValues(service, t, faults);
      const requests = Math.max(1, Math.round(p.rps * trafficFactor(t) * (RESOLUTION_MS / 1000) * (1 + 0.05 * rng.normal())));
      const mean = requests * errorRate;
      const sd = Math.sqrt(requests * errorRate * (1 - errorRate));
      let errors = Math.max(0, Math.round(mean + sd * rng.normal()));
      if (rng.chance(0.001)) errors += rng.int(1, Math.max(2, Math.round(requests * 0.015)));
      const rate = Math.min(1, errors / requests);

      let latency = latencyMs * Math.exp(0.06 * rng.normal());
      if (rng.chance(0.002)) latency *= rng.float(1.5, 2.5);

      onRow({ time: t, service, name: 'error_rate', value: rate });
      onRow({ time: t, service, name: 'latency_p95_ms', value: latency });
    }
  }
}

export function formatMetricValue(name: MetricName, value: number): string {
  return name === 'error_rate' ? value.toFixed(6) : value.toFixed(2);
}
