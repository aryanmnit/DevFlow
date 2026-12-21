import type { Anomaly, DetectRequest, DetectResult } from '@devflow/detector';
import { ConfigError } from '../src/config';
import { loadDetectionConfig } from '../src/detection/config';
import {
  dedupeKey,
  recordAnomalyTx,
  type IncidentStore,
  type IncidentTx,
  type OpenIncident,
  type SeriesPoint,
} from '../src/detection/incident-store';
import { findResolution } from '../src/detection/resolver';
import { scanRange } from '../src/detection/scanner';
import { Logger } from '../src/logger';
import { createCopilotJobHandler } from '../src/main';
import { RedisUpdateNotifier, UPDATES_CHANNEL } from '../src/updates';

const T0 = Date.UTC(2025, 0, 6, 3, 0);
const STEP = 15_000;

describe('dedupeKey', () => {
  it('floors onset to 10 minutes', () => {
    expect(dedupeKey('3', 'error_rate', Date.UTC(2025, 0, 6, 3, 19, 45))).toBe('3:error_rate:2025-01-06T03:10:00.000Z');
    expect(dedupeKey('3', 'error_rate', Date.UTC(2025, 0, 6, 3, 10))).toBe('3:error_rate:2025-01-06T03:10:00.000Z');
    expect(dedupeKey('3', 'latency_p95_ms', Date.UTC(2025, 0, 6, 3, 20))).toBe('3:latency_p95_ms:2025-01-06T03:20:00.000Z');
  });
});

describe('findResolution', () => {
  const inc = { onsetAt: T0, baseline: 0.004, scale: 0.002, threshold: 6 }; // within: |v - 0.004| < 0.012
  const pts = (values: number[]): SeriesPoint[] => values.map((value, i) => ({ time: T0 + i * STEP, value }));

  it('resolves after the metric stays within baseline for the quiet period', () => {
    const values = [0.05, 0.06, 0.05, 0.004, 0.005, 0.003, 0.004, 0.004, 0.005];
    // Quiet from index 3; 60 s later is index 7.
    expect(findResolution(pts(values), inc, 60_000)).toBe(T0 + 7 * STEP);
  });

  it('restarts the quiet period on a point outside baseline', () => {
    const values = [0.05, 0.004, 0.004, 0.04, 0.004, 0.004, 0.004, 0.004, 0.004];
    expect(findResolution(pts(values), inc, 60_000)).toBe(T0 + 8 * STEP);
  });

  it('stays open while the metric is elevated or the quiet period is incomplete', () => {
    expect(findResolution(pts([0.05, 0.05, 0.05, 0.05]), inc, 60_000)).toBeNull();
    expect(findResolution(pts([0.05, 0.004, 0.004]), inc, 60_000)).toBeNull();
  });
});

describe('loadDetectionConfig', () => {
  it('applies defaults and rejects bad values without echoing them', () => {
    expect(loadDetectionConfig({ DATABASE_URL: 'postgres://x' })).toMatchObject({
      detectorUrl: '127.0.0.1:50051',
      scanIntervalMs: 30000,
      scanLookbackMs: 3600000,
      resolveQuietMs: 300000,
    });
    expect(() => loadDetectionConfig({ DATABASE_URL: 'x', DETECTOR_SCAN_INTERVAL_MS: 'abc' })).toThrow(ConfigError);
    expect(() => loadDetectionConfig({})).toThrow(/DATABASE_URL/);
  });
});

function anomaly(serviceId: string, onsetAt: number): Anomaly {
  return {
    score: 20,
    serviceId,
    metric: 'error_rate',
    onsetAt,
    endAt: onsetAt + 10 * STEP,
    baseline: 0.004,
    observed: 0.06,
    mad: 0.001,
    scale: 0.0015,
    threshold: 6,
    ongoing: false,
    evidence: { from: onsetAt, to: onsetAt + 10 * STEP, baselineFrom: onsetAt - 3_600_000, points: [] },
  };
}

/** Mirrors the UNIQUE (dedupe_key) + ON CONFLICT DO NOTHING behaviour. */
class FakeStore implements IncidentStore {
  incidents = new Map<string, OpenIncident & { resolvedAt?: number }>();
  async listServiceIds() {
    return ['1', '2'];
  }
  async recordAnomaly(a: Anomaly) {
    const key = dedupeKey(a.serviceId, a.metric, a.onsetAt);
    if (this.incidents.has(key)) return { outcome: 'duplicate' as const, dedupeKey: key, incidentId: null };
    this.incidents.set(key, { id: key, serviceId: a.serviceId, metric: a.metric, onsetAt: a.onsetAt, baseline: a.baseline, scale: a.scale, threshold: a.threshold });
    return { outcome: 'created' as const, dedupeKey: key, incidentId: key };
  }
  async listOpenIncidents() {
    return [...this.incidents.values()].filter((i) => i.resolvedAt === undefined);
  }
  async readSeries() {
    return [];
  }
  async resolve() {
    return false;
  }
}

describe('scanRange', () => {
  it('scans every service and metric and skips a failing series', async () => {
    const calls: DetectRequest[] = [];
    const detector = {
      async detectAnomalies(req: DetectRequest): Promise<DetectResult> {
        calls.push(req);
        if (req.serviceId === '2' && req.metric === 'latency_p95_ms') throw Object.assign(new Error('boom'), { code: 14 });
        const anomalies = req.serviceId === '1' && req.metric === 'error_rate' ? [anomaly('1', T0 + 60_000)] : [];
        return { anomalies, pointsProcessed: 10 };
      },
    };
    const lines: string[] = [];
    const store = new FakeStore();
    const r = await scanRange({ detector, store, logger: new Logger((_l, line) => lines.push(line)) }, new Date(T0), new Date(T0 + 3_600_000), 300_000);
    expect(calls.map((c) => `${c.serviceId}/${c.metric}`)).toEqual([
      '1/error_rate',
      '1/latency_p95_ms',
      '2/error_rate',
      '2/latency_p95_ms',
    ]);
    expect(r).toMatchObject({ series: 4, failedSeries: 1, points: 30, anomalies: 1, incidentsCreated: 1 });
    expect(lines.some((l) => l.includes('detector call failed') && l.includes('code=14') && !l.includes('boom'))).toBe(true);
  });

  it('runs the copilot only after suspects are stored for a new incident', async () => {
    const detector = {
      async detectAnomalies(req: DetectRequest): Promise<DetectResult> {
        const anomalies = req.metric === 'error_rate' ? [anomaly(req.serviceId, T0 + 60_000)] : [];
        return { anomalies, pointsProcessed: 1 };
      },
    };
    const order: string[] = [];
    const correlator = {
      async correlate(i: { id: string; serviceId: string }) {
        order.push(`correlate ${i.serviceId}`);
        // Service 2's suspects already existed, so nothing was written.
        return { incidentId: i.id, answer: 'deployment' as const, suspects: [], written: i.serviceId === '1' };
      },
    };
    const copilot = {
      async summarize(id: string) {
        order.push(`summarize ${id.split(':')[0]}`);
        return { outcome: 'validated' };
      },
    };
    const r = await scanRange(
      { detector, store: new FakeStore(), logger: new Logger(() => undefined), correlator, copilot },
      new Date(T0),
      new Date(T0 + 3_600_000),
      300_000,
    );
    expect(order).toEqual(['correlate 1', 'summarize 1', 'correlate 2']);
    expect(r).toMatchObject({ incidentsCorrelated: 2, incidentsSummarized: 1, summaryFailures: 0 });
  });

  it('notifies the dashboard of new incidents, stored suspects and summaries', async () => {
    const detector = {
      async detectAnomalies(req: DetectRequest): Promise<DetectResult> {
        const anomalies = req.serviceId === '1' && req.metric === 'error_rate' ? [anomaly('1', T0 + 60_000)] : [];
        return { anomalies, pointsProcessed: 1 };
      },
    };
    const sent: string[] = [];
    const notifier = { notify: (type: string, id: string) => sent.push(`${type} ${id.split(':')[0]}`) };
    await scanRange(
      {
        detector,
        store: new FakeStore(),
        logger: new Logger(() => undefined),
        correlator: { correlate: async (i) => ({ incidentId: i.id, answer: 'deployment', suspects: [], written: true }) },
        copilot: { summarize: async () => ({ outcome: 'unverified' }) },
        notifier,
      },
      new Date(T0),
      new Date(T0 + 3_600_000),
      300_000,
    );
    expect(sent).toEqual(['incident 1', 'suspects 1', 'summary 1']);
  });
});

describe('RedisUpdateNotifier', () => {
  it('publishes the incident repository on the updates channel', async () => {
    const published: [string, string][] = [];
    const db = { query: async () => ({ rows: [{ repo_id: '3' }] as never[] }) };
    const n = new RedisUpdateNotifier(
      { publish: async (c: string, m: string) => published.push([c, m]) },
      db,
      new Logger(() => undefined),
      () => new Date('2025-01-06T00:00:00Z'),
    );
    await n.publish('suspects', '12');
    expect(published).toEqual([
      [UPDATES_CHANNEL, JSON.stringify({ type: 'suspects', repoId: '3', incidentId: '12', at: '2025-01-06T00:00:00.000Z' })],
    ]);
  });

  it('publishes a processed event with its delivery id', async () => {
    const published: [string, string][] = [];
    const n = new RedisUpdateNotifier(
      { publish: async (c: string, m: string) => published.push([c, m]) },
      { query: async () => ({ rows: [{ id: '8', repo_id: '3' }] as never[] }) },
      new Logger(() => undefined),
      () => new Date('2025-01-06T00:00:00Z'),
    );
    await n.publishEvent('d-1');
    expect(published).toEqual([
      [
        UPDATES_CHANNEL,
        JSON.stringify({ type: 'event', repoId: '3', eventId: '8', deliveryId: 'd-1', at: '2025-01-06T00:00:00.000Z' }),
      ],
    ]);
  });

  it('publishes nothing for an event without a repository', async () => {
    const published: string[] = [];
    const n = new RedisUpdateNotifier(
      { publish: async (_c: string, m: string) => published.push(m) },
      { query: async () => ({ rows: [{ id: '8', repo_id: null }] as never[] }) },
      new Logger(() => undefined),
    );
    await n.publishEvent('d-1');
    expect(published).toEqual([]);
  });

  it('logs and swallows publish failures', async () => {
    const lines: string[] = [];
    const n = new RedisUpdateNotifier(
      { publish: async () => Promise.reject(new Error('redis://secret@host')) },
      { query: async () => ({ rows: [{ repo_id: '1' }] as never[] }) },
      new Logger((_l, line) => lines.push(line)),
    );
    n.notify('incident', '1');
    await new Promise((r) => setImmediate(r));
    expect(lines.join('\n')).toContain('update publish failed');
    expect(lines.join('\n')).not.toContain('secret');
  });
});

describe('createCopilotJobHandler', () => {
  it('regenerates the summary and notifies only when one was stored', async () => {
    const sent: string[] = [];
    const notifier = { notify: (t: string, id: string) => sent.push(`${t} ${id}`) };
    const ok = createCopilotJobHandler({ summarize: async (id) => ({ outcome: 'validated', incidentId: id }) as never }, notifier);
    expect(await ok({ data: { incidentId: '5' } })).toEqual({ outcome: 'validated' });
    const failed = createCopilotJobHandler({ summarize: async () => ({ outcome: 'provider_error' }) as never }, notifier);
    expect(await failed({ data: { incidentId: '6' } })).toEqual({ outcome: 'provider_error' });
    expect(await ok({ data: { incidentId: 'x; DROP' } })).toEqual({ outcome: 'invalid_job' });
    expect(sent).toEqual(['summary 5']);
  });
});

/** In-memory IncidentTx with the same unique constraints as the schema. */
class FakeTx implements IncidentTx {
  incidents = new Map<string, { id: string; key: string; serviceId: string; metric: string; status: 'open' | 'resolved' }>();
  anomalies = new Map<string, string>(); // dedupe_key -> incident_id
  locks: string[] = [];
  private nextId = 1;
  private pendingMetric = '';
  async lockSeries(serviceId: string, metric: string) {
    this.locks.push(`${serviceId}:${metric}`);
    this.pendingMetric = metric;
  }
  async findOpenIncident(serviceId: string, metric: string) {
    const open = [...this.incidents.values()].filter((i) => i.status === 'open' && i.serviceId === serviceId && i.metric === metric);
    return open.length ? open[open.length - 1]!.id : null;
  }
  async insertIncident(key: string, serviceId: string) {
    if ([...this.incidents.values()].some((i) => i.key === key)) return null;
    const id = String(this.nextId++);
    this.incidents.set(id, { id, key, serviceId, metric: this.pendingMetric, status: 'open' });
    return id;
  }
  async insertAnomaly(_a: Anomaly, key: string, incidentId: string) {
    if (this.anomalies.has(key)) return false;
    this.anomalies.set(key, incidentId);
    return true;
  }
}

describe('recordAnomalyTx', () => {
  it('links an anomaly to the open incident for the same service and metric', async () => {
    const tx = new FakeTx();
    const first = await recordAnomalyTx(tx, anomaly('1', T0));
    // 25 minutes later: a different dedupe bucket, but incident 1 is still open.
    const later = await recordAnomalyTx(tx, anomaly('1', T0 + 25 * 60_000));
    expect(first).toMatchObject({ outcome: 'created', incidentId: '1' });
    expect(later).toEqual({ outcome: 'linked', dedupeKey: '1:error_rate:2025-01-06T03:20:00.000Z', incidentId: '1' });
    expect(tx.incidents.size).toBe(1);
    expect([...tx.anomalies.values()]).toEqual(['1', '1']);
    expect(tx.locks).toEqual(['1:error_rate', '1:error_rate']);
  });

  it('opens a new incident for another service, another metric, or after resolution', async () => {
    const tx = new FakeTx();
    await recordAnomalyTx(tx, anomaly('1', T0));
    expect((await recordAnomalyTx(tx, anomaly('2', T0))).outcome).toBe('created');
    expect((await recordAnomalyTx(tx, { ...anomaly('1', T0), metric: 'latency_p95_ms' })).outcome).toBe('created');
    tx.incidents.get('1')!.status = 'resolved';
    expect((await recordAnomalyTx(tx, anomaly('1', T0 + 60 * 60_000))).outcome).toBe('created');
    expect(tx.incidents.size).toBe(4);
  });

  it('reprocessing the same anomaly writes nothing, open or resolved', async () => {
    const tx = new FakeTx();
    await recordAnomalyTx(tx, anomaly('1', T0));
    expect((await recordAnomalyTx(tx, anomaly('1', T0))).outcome).toBe('duplicate');
    tx.incidents.get('1')!.status = 'resolved';
    expect((await recordAnomalyTx(tx, anomaly('1', T0))).outcome).toBe('duplicate');
    expect(tx.incidents.size).toBe(1);
    expect(tx.anomalies.size).toBe(1);
  });
});
