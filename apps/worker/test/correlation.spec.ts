import * as fc from 'fast-check';
import * as fs from 'fs';
import { ConfigError } from '../src/config';
import { buildChange, type DeploymentCandidate, type RelatedEvent } from '../src/correlation/change';
import {
  DEFAULT_WEIGHTS_PATH,
  SIGNALS,
  assertSumsToOne,
  loadCorrelationConfig,
  parseWeightsYaml,
  type CorrelationConfig,
} from '../src/correlation/config';
import { answerFor, correlateIncident, type CorrelationStore, type SuspectRow } from '../src/correlation/engine';
import { globToRegExp } from '../src/correlation/glob';
import {
  blastRadiusScore,
  changeRiskScore,
  combine,
  dependencyDistance,
  historicalScore,
  serviceOverlapScore,
  temporalScore,
  type PriorBlame,
  type ServiceInfo,
} from '../src/correlation/signals';

const MIN = 60_000;
const TAU = 15 * MIN;
const WINDOW = 120 * MIN;
const cfg: CorrelationConfig = loadCorrelationConfig({});

// database <- user <- payment <- order (each also depends on database / user as in services.yaml)
const SERVICES: ServiceInfo[] = [
  { id: '1', name: 'database', pathPatterns: ['db/**', 'services/database/**'], dependsOn: [] },
  { id: '2', name: 'user', pathPatterns: ['services/user/**'], dependsOn: ['1'] },
  { id: '3', name: 'payment', pathPatterns: ['services/payment/**'], dependsOn: ['1', '2'] },
  { id: '4', name: 'order', pathPatterns: ['services/order/**'], dependsOn: ['3'] },
  { id: '5', name: 'search', pathPatterns: ['services/search/**'], dependsOn: [] },
];

describe('weights', () => {
  it('config/correlation-weights.yaml weights sum to 1', () => {
    const parsed = parseWeightsYaml(fs.readFileSync(DEFAULT_WEIGHTS_PATH, 'utf8'));
    const sum = SIGNALS.reduce((s, k) => s + parsed.weights[k], 0);
    expect(sum).toBeCloseTo(1, 12);
    expect(parsed.weights).toEqual({ temporal: 0.35, service_overlap: 0.3, change_risk: 0.15, blast_radius: 0.1, historical: 0.1 });
    expect(Object.values(parsed.changeRisk.factors).reduce((s, w) => s + w, 0)).toBeCloseTo(1, 12);
  });

  it('rejects weights that do not sum to 1', () => {
    expect(() => assertSumsToOne({ a: 0.5, b: 0.4 })).toThrow(ConfigError);
    expect(() => assertSumsToOne({ a: 0.35, b: 0.3, c: 0.15, d: 0.1, e: 0.1 })).not.toThrow();
    const text = fs.readFileSync(DEFAULT_WEIGHTS_PATH, 'utf8').replace('temporal: 0.35', 'temporal: 0.40');
    expect(() => parseWeightsYaml(text)).toThrow(/must sum to 1/);
  });

  it('applies env defaults and validates overrides', () => {
    expect(cfg).toMatchObject({ lookbackMs: 2 * 60 * MIN, tauMs: TAU, threshold: 0.3 });
    expect(loadCorrelationConfig({ CORRELATION_THRESHOLD: '0.5' }).threshold).toBe(0.5);
    expect(() => loadCorrelationConfig({ CORRELATION_THRESHOLD: '2' })).toThrow(ConfigError);
    expect(() => loadCorrelationConfig({ CORRELATION_LOOKBACK_MS: '-1' })).toThrow(ConfigError);
    expect(() => loadCorrelationConfig({ CORRELATION_WEIGHTS_PATH: 'does/not/exist.yaml' })).toThrow(ConfigError);
  });
});

describe('temporalScore', () => {
  it('is 1 at dt = 0 and exp(-dt/tau) inside the window', () => {
    expect(temporalScore(0, TAU, WINDOW)).toBe(1);
    expect(temporalScore(TAU, TAU, WINDOW)).toBeCloseTo(Math.exp(-1), 12);
    expect(temporalScore(6 * MIN, TAU, WINDOW)).toBeCloseTo(Math.exp(-0.4), 12);
    expect(temporalScore(WINDOW, TAU, WINDOW)).toBeCloseTo(Math.exp(-8), 12);
  });

  it('is 0 beyond the window, after onset, or for invalid input', () => {
    expect(temporalScore(WINDOW + 1, TAU, WINDOW)).toBe(0);
    expect(temporalScore(10 * WINDOW, TAU, WINDOW)).toBe(0);
    expect(temporalScore(-1, TAU, WINDOW)).toBe(0);
    expect(temporalScore(Number.NaN, TAU, WINDOW)).toBe(0);
  });

  it('decreases with dt', () => {
    expect(temporalScore(MIN, TAU, WINDOW)).toBeGreaterThan(temporalScore(5 * MIN, TAU, WINDOW));
  });
});

describe('globToRegExp', () => {
  it('matches ** across segments and * within one', () => {
    expect(globToRegExp('services/payment/**').test('services/payment/src/a.ts')).toBe(true);
    expect(globToRegExp('services/payment/**').test('services/payments/a.ts')).toBe(false);
    expect(globToRegExp('**/migrations/**').test('db/migrations/0041_add.sql')).toBe(true);
    expect(globToRegExp('**/*.yaml').test('deploy.yaml')).toBe(true);
    expect(globToRegExp('**/*.yaml').test('a/b/c.yaml')).toBe(true);
    expect(globToRegExp('*.ts').test('a/b.ts')).toBe(false);
    expect(globToRegExp('a.b').test('axb')).toBe(false);
  });
});

describe('serviceOverlapScore', () => {
  const payment = SERVICES[2]!.pathPatterns;
  it('is the fraction of changed files owned by the affected service', () => {
    expect(serviceOverlapScore(['services/payment/src/a.ts', 'services/payment/test/a.spec.ts'], payment)).toBe(1);
    expect(serviceOverlapScore(['services/payment/src/a.ts', 'docs/x.md'], payment)).toBe(0.5);
    expect(serviceOverlapScore(['services/user/src/a.ts'], payment)).toBe(0);
  });
  it('is 0 with no files or no patterns', () => {
    expect(serviceOverlapScore([], payment)).toBe(0);
    expect(serviceOverlapScore(['services/payment/a.ts'], [])).toBe(0);
  });
});

describe('changeRiskScore', () => {
  const base = { files: ['services/payment/src/a.ts'], linesChanged: 0, failedChecks: [], skippedChecks: [] };
  const f = cfg.changeRisk.factors;
  it('is 0 for an empty, clean code change', () => {
    expect(changeRiskScore(base, cfg.changeRisk).score).toBe(0);
  });
  it('normalizes lines on a log scale, capped at 1', () => {
    expect(changeRiskScore({ ...base, linesChanged: cfg.changeRisk.linesCap }, cfg.changeRisk).factors.lines).toBeCloseTo(1, 12);
    expect(changeRiskScore({ ...base, linesChanged: 10 * cfg.changeRisk.linesCap }, cfg.changeRisk).factors.lines).toBe(1);
    const mid = changeRiskScore({ ...base, linesChanged: 30 }, cfg.changeRisk).factors.lines;
    expect(mid).toBeGreaterThan(0);
    expect(mid).toBeLessThan(1);
  });
  it('adds migration, config, failed-check and skipped-check factors', () => {
    expect(changeRiskScore({ ...base, files: ['db/migrations/0041_add_index.sql'] }, cfg.changeRisk).score).toBeCloseTo(f.migration, 12);
    expect(changeRiskScore({ ...base, files: ['services/user/config/user.yaml'] }, cfg.changeRisk).score).toBeCloseTo(f.config, 12);
    expect(changeRiskScore({ ...base, failedChecks: ['test'] }, cfg.changeRisk).score).toBeCloseTo(f.failed_check, 12);
    expect(changeRiskScore({ ...base, skippedChecks: ['lint'] }, cfg.changeRisk).score).toBeCloseTo(f.skipped_check, 12);
  });
  it('reaches 1 when every factor is maxed', () => {
    const all = {
      files: ['db/migrations/1.sql', 'services/a/config/a.env'],
      linesChanged: 5000,
      failedChecks: ['test'],
      skippedChecks: ['lint'],
    };
    expect(changeRiskScore(all, cfg.changeRisk).score).toBeCloseTo(1, 12);
  });
});

describe('blastRadiusScore', () => {
  it('is 1 for the same service and decays by dependency distance', () => {
    expect(blastRadiusScore('3', ['3'], SERVICES, 0.5)).toEqual({ score: 1, distance: 0 });
    expect(blastRadiusScore('3', ['2'], SERVICES, 0.5)).toEqual({ score: 0.5, distance: 1 });
    expect(blastRadiusScore('4', ['2'], SERVICES, 0.5)).toEqual({ score: 0.25, distance: 2 });
    expect(blastRadiusScore('4', ['2', '3'], SERVICES, 0.5).score).toBe(0.5); // closest wins
  });
  it('is 0 when unrelated, reversed, or nothing changed', () => {
    expect(blastRadiusScore('3', ['5'], SERVICES, 0.5).score).toBe(0);
    expect(blastRadiusScore('1', ['3'], SERVICES, 0.5).score).toBe(0); // database does not depend on payment
    expect(blastRadiusScore('3', [], SERVICES, 0.5)).toEqual({ score: 0, distance: null });
  });
  it('dependencyDistance handles cycles', () => {
    const cyclic: ServiceInfo[] = [
      { id: 'a', name: 'a', pathPatterns: [], dependsOn: ['b'] },
      { id: 'b', name: 'b', pathPatterns: [], dependsOn: ['a'] },
    ];
    expect(dependencyDistance('a', 'b', cyclic)).toBe(1);
    expect(dependencyDistance('a', 'c', cyclic)).toBeNull();
  });
});

describe('historicalScore', () => {
  const change = { eventId: '10', author: 'alice', files: ['services/payment/src/a.ts'] };
  it('is 0 with no prior incidents', () => {
    expect(historicalScore(change, ['3'], []).score).toBe(0);
  });
  it('averages saturating author, service and path matches', () => {
    const prior: PriorBlame[] = [{ eventId: '7', author: 'alice', files: ['services/payment/src/a.ts'], serviceIds: ['3'] }];
    expect(historicalScore(change, ['3'], prior).score).toBeCloseTo(0.5, 12);
    const authorOnly: PriorBlame[] = [{ eventId: '7', author: 'alice', files: ['x'], serviceIds: ['9'] }];
    expect(historicalScore(change, ['3'], authorOnly).score).toBeCloseTo(0.5 / 3, 12);
    const many = Array.from({ length: 40 }, (_, i) => ({ ...prior[0]!, eventId: String(i + 100) }));
    expect(historicalScore(change, ['3'], many).score).toBeLessThanOrEqual(1);
    expect(historicalScore(change, ['3'], many).score).toBeGreaterThan(0.99);
  });
  it('ignores earlier blames of the same deployment', () => {
    const prior: PriorBlame[] = [{ eventId: '10', author: 'alice', files: change.files, serviceIds: ['3'] }];
    expect(historicalScore(change, ['3'], prior).score).toBe(0);
  });
});

describe('combine', () => {
  it('sums weighted contributions', () => {
    const raw = { temporal: Math.exp(-0.4), service_overlap: 1, change_risk: 0.8, blast_radius: 0.5, historical: 0.3 };
    const { score, signals } = combine(raw, cfg.weights);
    const expected = 0.35 * Math.exp(-0.4) + 0.3 + 0.15 * 0.8 + 0.1 * 0.5 + 0.1 * 0.3;
    expect(score).toBeCloseTo(expected, 12);
    expect(signals.temporal).toEqual({ raw: raw.temporal, weight: 0.35, contribution: 0.35 * raw.temporal });
    expect(combine({ temporal: 1, service_overlap: 1, change_risk: 1, blast_radius: 1, historical: 1 }, cfg.weights).score).toBeCloseTo(1, 12);
  });

  it('keeps scores within [0, 1] for any input', () => {
    const anyNum = fc.oneof(fc.double(), fc.constant(Number.NaN), fc.constant(Infinity));
    fc.assert(
      fc.property(fc.record({ temporal: anyNum, service_overlap: anyNum, change_risk: anyNum, blast_radius: anyNum, historical: anyNum }), (raw) => {
        const { score, signals } = combine(raw, cfg.weights);
        expect(score).toBeGreaterThanOrEqual(0);
        expect(score).toBeLessThanOrEqual(1);
        for (const s of Object.values(signals)) {
          expect(s.raw).toBeGreaterThanOrEqual(0);
          expect(s.raw).toBeLessThanOrEqual(1);
        }
      }),
    );
  });
});

const T = Date.UTC(2025, 0, 6, 3, 15);
const SHA = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);

function relatedFor(sha: string, head: string, files: string[], author: string, conclusions: Record<string, string>): RelatedEvent[] {
  return [
    {
      type: 'pull_request',
      occurredAt: T - 20 * MIN,
      actor: author,
      payload: {
        pull_request: {
          number: 102,
          user: { login: author },
          merge_commit_sha: sha,
          head: { sha: head },
          additions: 50,
          deletions: 10,
          files: files.map((filename) => ({ filename, additions: 20, deletions: 5, changes: 25 })),
        },
      },
    },
    { type: 'push', occurredAt: T - 19 * MIN, actor: author, payload: { after: sha, head_commit: { author: { username: author } } } },
    ...Object.entries(conclusions).map(([name, conclusion], i) => ({
      type: 'check_run',
      occurredAt: T - 60 * MIN + i,
      actor: 'github-actions[bot]',
      payload: { check_run: { name, conclusion, head_sha: head } },
    })),
  ];
}

describe('buildChange', () => {
  it('reads files, lines, author and latest check conclusions', () => {
    const d: DeploymentCandidate = { deploymentId: '1', eventId: '9', sha: SHA, startedAt: T - 6 * MIN, payload: {} };
    const related = relatedFor(SHA, HEAD, ['services/payment/src/a.ts', 'db/migrations/1.sql'], 'carol', { build: 'success', test: 'failure', lint: 'skipped' });
    // A later re-run of "test" succeeded: the latest conclusion wins.
    related.push({ type: 'check_run', occurredAt: T - 30 * MIN, actor: null, payload: { check_run: { name: 'test', conclusion: 'success', head_sha: HEAD } } });
    expect(buildChange(d, related)).toEqual({
      eventId: '9',
      deploymentId: '1',
      sha: SHA,
      startedAt: T - 6 * MIN,
      author: 'carol',
      prNumber: 102,
      files: ['db/migrations/1.sql', 'services/payment/src/a.ts'],
      linesChanged: 50,
      failedChecks: [],
      skippedChecks: ['lint'],
    });
  });

  it('falls back to push commit files when there is no pull request', () => {
    const d: DeploymentCandidate = { deploymentId: '1', eventId: '9', sha: SHA, startedAt: T, payload: {} };
    const push: RelatedEvent = {
      type: 'push',
      occurredAt: T,
      actor: 'dave',
      payload: { after: SHA, pusher: { name: 'dave' }, commits: [{ added: ['a.ts'], modified: ['b.ts'], removed: [] }] },
    };
    expect(buildChange(d, [push])).toMatchObject({ author: 'dave', files: ['a.ts', 'b.ts'], linesChanged: 0, prNumber: null });
  });
});

class FakeCorrelationStore implements CorrelationStore {
  written = new Map<string, SuspectRow[]>();
  constructor(
    private readonly deployments: DeploymentCandidate[],
    private readonly related: Map<string, RelatedEvent[]>,
  ) {}
  async loadServices() {
    return { repoId: '1', services: SERVICES };
  }
  async listCandidates(_repo: string, from: Date, to: Date) {
    return this.deployments.filter((d) => d.startedAt >= from.getTime() && d.startedAt <= to.getTime());
  }
  async relatedEvents(_repo: string, sha: string) {
    return this.related.get(sha) ?? [];
  }
  async priorBlames() {
    return [];
  }
  async writeSuspects(id: string, rows: SuspectRow[], replace: boolean) {
    if (this.written.has(id) && !replace) return false;
    this.written.set(id, rows);
    return true;
  }
}

describe('correlateIncident', () => {
  const incident = { id: '1', serviceId: '3', metric: 'error_rate', onsetAt: T };
  const sha2 = 'c'.repeat(40);
  const sha3 = 'd'.repeat(40);
  const deployments: DeploymentCandidate[] = [
    { deploymentId: '1', eventId: '11', sha: SHA, startedAt: T - 7 * MIN, payload: {} }, // payment change
    { deploymentId: '2', eventId: '12', sha: sha2, startedAt: T - 3 * MIN, payload: {} }, // docs change, closer
    { deploymentId: '3', eventId: '13', sha: sha3, startedAt: T - 3 * 60 * MIN, payload: {} }, // outside lookback
  ];
  const related = new Map([
    [SHA, relatedFor(SHA, HEAD, ['services/payment/src/a.ts'], 'carol', { build: 'success' })],
    [sha2, relatedFor(sha2, 'e'.repeat(40), ['docs/runbook.md'], 'bob', { build: 'success' })],
  ]);

  it('ranks candidates in the lookback and writes a breakdown per suspect', async () => {
    const store = new FakeCorrelationStore(deployments, related);
    const r = await correlateIncident(store, cfg, incident);
    expect(r.answer).toBe('deployment');
    expect(r.suspects.map((s) => s.eventId)).toEqual(['11', '12']);
    const top = r.suspects[0]!;
    expect(top.breakdown.rank).toBe(1);
    const parts = Object.values(top.breakdown.signals);
    expect(parts.reduce((s, p) => s + p.contribution, 0)).toBeCloseTo(top.score, 12);
    for (const p of parts) expect(p.contribution).toBeCloseTo(p.raw * p.weight, 12);
    expect(top.breakdown.signals.service_overlap.raw).toBe(1);
    expect(top.breakdown.signals.blast_radius.raw).toBe(1);
    expect(top.breakdown.change).toMatchObject({ author: 'carol', service_ids: ['3'] });
    for (const s of r.suspects) {
      expect(s.score).toBeGreaterThanOrEqual(0);
      expect(s.score).toBeLessThanOrEqual(1);
    }
    expect(store.written.get('1')).toHaveLength(2);
    expect((await correlateIncident(store, cfg, incident)).written).toBe(false);
    expect((await correlateIncident(store, cfg, incident, true)).written).toBe(true);
  });

  it('answers no_deployment when the top score is below the threshold or there are no candidates', async () => {
    const onlyDocs = new FakeCorrelationStore([{ ...deployments[1]!, startedAt: T - 90 * MIN }], related);
    const r = await correlateIncident(onlyDocs, cfg, incident);
    expect(r.suspects).toHaveLength(1);
    expect(r.suspects[0]!.score).toBeLessThan(cfg.threshold);
    expect(r.answer).toBe('no_deployment');
    const none = await correlateIncident(new FakeCorrelationStore([], related), cfg, incident);
    expect(none).toMatchObject({ answer: 'no_deployment', suspects: [] });
    expect(answerFor([{ score: 0.3 }], 0.3)).toBe('deployment');
    expect(answerFor([{ score: 0.29 }], 0.3)).toBe('no_deployment');
  });
});
