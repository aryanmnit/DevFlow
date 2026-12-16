import * as grpc from '@grpc/grpc-js';
import { DetectorClient } from '../src/client';
import {
  DEFAULT_OPTIONS,
  MAD_SCALE,
  detect,
  mad,
  madFloor,
  median,
  robustScore,
  scorePoints,
  type DetectOptions,
  type Point,
} from '../src/detect';
import { bindServer, createServer } from '../src/server';
import type { MetricStore } from '../src/store';

const STEP = 15_000;
const T0 = Date.UTC(2025, 0, 6);
const OPTS: DetectOptions = { ...DEFAULT_OPTIONS, windowMs: 60 * STEP, minWindowPoints: 20 };

/** Deterministic noise in [-1, 1]. */
function noise(i: number): number {
  return Math.sin(i * 12.9898) * 0.5 + Math.sin(i * 78.233) * 0.5;
}

function series(n: number, f: (i: number) => number): Point[] {
  return Array.from({ length: n }, (_, i) => ({ time: T0 + i * STEP, value: f(i) }));
}

describe('median and MAD', () => {
  it('median of odd and even lengths', () => {
    expect(median([5, 1, 3])).toBe(3);
    expect(median([4, 1, 3, 2])).toBe(2.5);
  });

  it('MAD of a known sample', () => {
    // median 2, |x - 2| = [1, 1, 0, 0, 2, 4, 7] -> MAD 1
    expect(mad([1, 1, 2, 2, 4, 6, 9])).toBe(1);
  });

  it('score = |observed - median| / (1.4826 * MAD)', () => {
    expect(robustScore(10, 4, 2, 1e-6)).toBeCloseTo(6 / (MAD_SCALE * 2), 12);
  });

  it('zero MAD uses the floor instead of dividing by zero', () => {
    const flat = [0.5, 0.5, 0.5, 0.5, 0.5];
    const m = median(flat);
    expect(mad(flat, m)).toBe(0);
    const floor = madFloor(m, { madFloorRatio: 0.05, madFloorAbs: 1e-4 });
    expect(floor).toBeCloseTo(0.025, 12);
    const s = robustScore(0.6, m, 0, floor);
    expect(Number.isFinite(s)).toBe(true);
    expect(s).toBeCloseTo(0.1 / (MAD_SCALE * 0.025), 9);
    // Median 0 falls back to the absolute floor.
    expect(madFloor(0, { madFloorRatio: 0.05, madFloorAbs: 1e-4 })).toBe(1e-4);
    expect(robustScore(0, 0, 0, 1e-4)).toBe(0);
    expect(() => robustScore(1, 0, 0, 0)).toThrow();
  });

  it('rolling scorer matches a brute-force median/MAD', () => {
    const pts = series(150, (i) => 100 + 7 * noise(i) + (i % 13 === 0 ? 40 : 0));
    const from = pts[70]!.time;
    for (const s of scorePoints(pts, from, pts[149]!.time, OPTS)) {
      const win = pts.filter((p) => p.time >= s.time - OPTS.windowMs && p.time < s.time).map((p) => p.value);
      const med = median(win);
      expect(s.median).toBeCloseTo(med, 9);
      expect(s.mad).toBeCloseTo(mad(win, med), 9);
    }
  });
});

describe('detect', () => {
  const base = (i: number) => 100 + 5 * noise(i);

  it('flat baseline (MAD 0) with a step is detected without NaN or Infinity', () => {
    const pts = series(200, (i) => (i >= 120 && i < 140 ? 0.05 : 0));
    const [a, ...rest] = detect(pts, pts[60]!.time, pts[199]!.time, OPTS);
    expect(rest).toHaveLength(0);
    expect(a!.onsetAt).toBe(pts[120]!.time);
    expect(a!.baseline).toBe(0);
    expect(a!.mad).toBe(0);
    expect(Number.isFinite(a!.score)).toBe(true);
  });

  it('ignores runs shorter than minConsecutive', () => {
    const pts = series(200, (i) => (i >= 120 && i < 120 + OPTS.minConsecutive - 1 ? 1000 : base(i)));
    expect(detect(pts, pts[60]!.time, pts[199]!.time, OPTS)).toEqual([]);
  });

  it('reports onset, baseline, observed peak and evidence', () => {
    const pts = series(240, (i) => (i >= 150 && i < 180 ? 300 + i : base(i)));
    const [a, ...rest] = detect(pts, pts[60]!.time, pts[239]!.time, OPTS);
    expect(rest).toHaveLength(0);
    expect(a!.onsetAt).toBe(pts[150]!.time);
    expect(a!.endAt).toBe(pts[179]!.time);
    expect(a!.baseline).toBeGreaterThan(94);
    expect(a!.baseline).toBeLessThan(106);
    // observed is the value at the peak score (not necessarily the largest value).
    const peak = a!.evidence.points.reduce((m, p) => (p.score > m.score ? p : m));
    expect(a!.observed).toBe(peak.value);
    expect(a!.score).toBe(peak.score);
    expect(a!.observed).toBeGreaterThanOrEqual(450);
    expect(a!.ongoing).toBe(false);
    expect(a!.evidence.from).toBe(a!.onsetAt);
    expect(a!.evidence.baselineFrom).toBe(a!.onsetAt - OPTS.windowMs);
    expect(a!.evidence.points[0]!.time).toBe(pts[150 - OPTS.evidenceContextPoints]!.time);
  });

  it('merges runs separated by a short gap', () => {
    const high = (i: number) => (i >= 150 && i < 160) || (i >= 163 && i < 175);
    const pts = series(240, (i) => (high(i) ? 400 : base(i)));
    const out = detect(pts, pts[60]!.time, pts[239]!.time, OPTS);
    expect(out).toHaveLength(1);
    expect(detect(pts, pts[60]!.time, pts[239]!.time, { ...OPTS, mergeGapPoints: 0 })).toHaveLength(2);
  });

  it('marks an anomaly still above threshold at `to` as ongoing', () => {
    const pts = series(200, (i) => (i >= 190 ? 400 : base(i)));
    const [a] = detect(pts, pts[60]!.time, pts[199]!.time, OPTS);
    expect(a!.ongoing).toBe(true);
  });
});

describe('gRPC DetectAnomalies', () => {
  const pts = series(240, (i) => (i >= 150 && i < 180 ? 400 : 100 + 5 * noise(i)));
  const store: MetricStore = {
    readSeries: async (_s, _m, from, to) => pts.filter((p) => p.time >= from.getTime() && p.time <= to.getTime()),
  };
  let server: grpc.Server;
  let client: DetectorClient;

  beforeAll(async () => {
    server = createServer(store, OPTS);
    const port = await bindServer(server, '127.0.0.1:0');
    client = new DetectorClient(`127.0.0.1:${port}`);
  });

  afterAll(() => {
    client.close();
    server.forceShutdown();
  });

  it('returns the anomaly with service, metric and timestamps', async () => {
    const res = await client.detectAnomalies({
      serviceId: '3',
      metric: 'error_rate',
      from: new Date(pts[60]!.time),
      to: new Date(pts[239]!.time),
    });
    expect(res.pointsProcessed).toBe(180);
    expect(res.anomalies).toHaveLength(1);
    const a = res.anomalies[0]!;
    expect(a.serviceId).toBe('3');
    expect(a.metric).toBe('error_rate');
    expect(a.onsetAt).toBe(pts[150]!.time);
    expect(a.threshold).toBe(OPTS.threshold);
    expect(a.evidence.points.length).toBeGreaterThan(30);
  });

  it('rejects an unknown metric with INVALID_ARGUMENT', async () => {
    await expect(
      client.detectAnomalies({ serviceId: '3', metric: 'cpu', from: new Date(T0), to: new Date(T0 + STEP) }),
    ).rejects.toMatchObject({ code: grpc.status.INVALID_ARGUMENT });
  });
});
