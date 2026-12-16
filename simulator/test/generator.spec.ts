import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { loadDependencyMap, loadServices, servicesForFile } from '../src/config';
import { writeDataset } from '../src/generate';
import { generate, type GeneratedFiles } from '../src/generator';
import type { SimEvent } from '../src/github-events';

const config = loadServices();

describe('generator determinism', () => {
  let a: GeneratedFiles;
  beforeAll(() => {
    a = generate(config, { seed: 7 });
  });

  it('same seed gives identical output', () => {
    const b = generate(config, { seed: 7 });
    for (const name of Object.keys(a) as (keyof GeneratedFiles)[]) {
      expect(b[name]).toBe(a[name]);
    }
  });

  it('different seed gives different output', () => {
    const c = generate(config, { seed: 8 });
    expect(c['events.json']).not.toBe(a['events.json']);
    expect(c['metrics.csv']).not.toBe(a['metrics.csv']);
  });

  it('same seed writes byte-identical files', () => {
    const d1 = fs.mkdtempSync(path.join(os.tmpdir(), 'sim-a-'));
    const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'sim-b-'));
    try {
      const names = writeDataset(d1, 3, '2025-01-06T00:00:00Z');
      writeDataset(d2, 3, '2025-01-06T00:00:00Z');
      for (const n of names) {
        expect(fs.readFileSync(path.join(d2, n)).equals(fs.readFileSync(path.join(d1, n)))).toBe(true);
      }
    } finally {
      fs.rmSync(d1, { recursive: true, force: true });
      fs.rmSync(d2, { recursive: true, force: true });
    }
  });
});

describe('generated dataset', () => {
  const files = generate(config, { seed: 42 });
  const events = JSON.parse(files['events.json']) as SimEvent[];
  const gt = JSON.parse(files['ground_truth.json']);
  const incidents = JSON.parse(files['incidents.json']) as { id: string }[];
  type GtScenario = {
    fault_type: string;
    incident_id: string | null;
    causal_deployment: { sha: string; deployment_id: number } | null;
    decoy_deployments: { sha: string; deployment_id: number }[];
  };
  const scenarios = gt.scenarios as GtScenario[];

  it('covers all 6 scenario types with 20+ labeled incidents', () => {
    expect(new Set(scenarios.map((s) => s.fault_type))).toEqual(
      new Set(['bad_deployment', 'slow_db_query', 'config_error', 'dependency_failure', 'harmless_deployment', 'competing_deployments']),
    );
    expect(incidents.length).toBeGreaterThanOrEqual(20);
    expect(scenarios.filter((s) => s.fault_type === 'harmless_deployment' && s.incident_id === null).length).toBeGreaterThan(0);
    expect(scenarios.every((s) => s.fault_type === 'harmless_deployment' || s.incident_id !== null)).toBe(true);
  });

  it('competing deployments are minutes apart with one cause', () => {
    const deployAt = new Map<string, number>();
    for (const e of events) {
      if (e.event === 'deployment') {
        const d = e.payload.deployment as { sha: string; created_at: string };
        deployAt.set(d.sha, Date.parse(d.created_at));
      }
    }
    for (const s of scenarios.filter((x) => x.fault_type === 'competing_deployments')) {
      expect(s.causal_deployment).not.toBeNull();
      expect(s.decoy_deployments).toHaveLength(1);
      const gap = Math.abs(deployAt.get(s.causal_deployment!.sha)! - deployAt.get(s.decoy_deployments[0]!.sha)!);
      expect(gap).toBeGreaterThanOrEqual(2 * 60_000);
      expect(gap).toBeLessThan(7 * 60_000);
    }
  });

  it('emits every event type with GitHub payload shapes and valid delivery ids', () => {
    const types = new Set(events.map((e) => e.event));
    expect(types).toEqual(new Set(['pull_request', 'push', 'check_run', 'deployment']));
    expect(new Set(events.map((e) => e.delivery_id)).size).toBe(events.length);
    const conclusions = new Set(
      events.filter((e) => e.event === 'check_run').map((e) => (e.payload.check_run as { conclusion: string }).conclusion),
    );
    expect(conclusions).toEqual(new Set(['success', 'failure', 'skipped']));
    const merged = events.find((e) => e.event === 'pull_request' && e.payload.action === 'closed')!;
    const pr = merged.payload.pull_request as Record<string, unknown>;
    expect(pr.merged).toBe(true);
    expect(typeof pr.merged_at).toBe('string');
    expect(typeof pr.created_at).toBe('string');
    expect((pr.user as { login: string }).login).toBeTruthy();
    expect(Array.isArray(pr.files)).toBe(true);
    const push = events.find((e) => e.event === 'push')!;
    expect((push.payload.commits as { id: string }[]).every((c) => /^[0-9a-f]{40}$/.test(c.id))).toBe(true);
    for (const e of events) {
      expect((e.payload.repository as { id: number }).id).toBe(config.repository.github_id);
    }
  });

  it('includes migration, config and single-service changes', () => {
    const files = events
      .filter((e) => e.event === 'pull_request' && e.payload.action === 'opened')
      .map((e) => ((e.payload.pull_request as { files: { filename: string }[] }).files).map((f) => f.filename));
    const flat = files.flat();
    expect(flat.some((f) => /^db\/migrations\/[^/]+$/.test(f))).toBe(true);
    expect(flat.some((f) => f.endsWith('.yaml'))).toBe(true);
    expect(flat.some((f) => f.endsWith('.env'))).toBe(true);
    expect(
      files.some((fs) => {
        const owners = new Set(fs.flatMap((f) => servicesForFile(f, config.services)));
        return owners.size === 1 && fs.every((f) => servicesForFile(f, config.services).length === 1);
      }),
    ).toBe(true);
  });

  it('keeps labels out of the non-ground-truth files', () => {
    for (const name of ['events.json', 'deployments.csv', 'incidents.json', 'metrics.csv'] as const) {
      expect(files[name]).not.toMatch(/causal|fault_type|decoy|scn_/);
    }
  });
});

describe('config', () => {
  it('dependency-map.yaml agrees with services.yaml depends_on', () => {
    const fromServices = config.services.flatMap((s) => s.depends_on.map((d) => `${s.name}->${d}`)).sort();
    const fromMap = loadDependencyMap().map((e) => `${e.from}->${e.to}`).sort();
    expect(fromMap).toEqual(fromServices);
  });
});

describe('ground_truth.json access', () => {
  const root = path.resolve(__dirname, '..', '..');
  const producer = path.join(root, 'simulator', 'src', 'generator.ts');

  function walk(dir: string, out: string[]): void {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (['node_modules', 'dist', '.git', '.next', 'data', 'coverage'].includes(entry.name)) continue;
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(p, out);
      else if (/\.(ts|tsx|js|mjs|cjs|py|go|rs)$/.test(entry.name)) out.push(p);
    }
  }

  it('only eval/ code references ground_truth.json', () => {
    const files: string[] = [];
    for (const d of ['apps', 'services', 'simulator']) {
      const p = path.join(root, d);
      if (fs.existsSync(p)) walk(p, files);
    }
    const offenders = files.filter(
      (f) => f !== producer && f !== __filename && fs.readFileSync(f, 'utf8').includes('ground_truth'),
    );
    expect(offenders).toEqual([]);
  });
});
