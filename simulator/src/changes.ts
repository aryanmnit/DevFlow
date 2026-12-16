import type { Rng } from './rng';

export type CheckConclusion = 'success' | 'failure' | 'skipped';

export interface FileChange {
  filename: string;
  status: 'added' | 'modified';
  additions: number;
  deletions: number;
}

export interface CheckRun {
  id: number;
  name: string;
  conclusion: CheckConclusion;
  startedAt: number;
  completedAt: number;
}

/** One pull request that is merged, pushed to main, and deployed. */
export interface Change {
  key: string;
  prNumber: number;
  prId: number;
  title: string;
  author: string;
  branch: string;
  files: FileChange[];
  headSha: string;
  mergeSha: string;
  openedAt: number;
  mergedAt: number;
  deployAt: number;
  deploymentId: number;
  checks: CheckRun[];
}

/** What a change touches. The simulator picks concrete file paths from it. */
export type ChangeKind =
  | { kind: 'code'; service: string }
  | { kind: 'config'; service: string }
  | { kind: 'migration' }
  | { kind: 'db-query' }
  | { kind: 'docs' }
  | { kind: 'shared-config' };

export const AUTHORS = ['alice', 'bob', 'carol', 'dave', 'erin', 'frank'] as const;

const MODULES = ['handlers', 'client', 'validation', 'retry', 'cache', 'serializer', 'routes'];
const MIGRATION_NAMES = ['add_index', 'add_column', 'backfill', 'drop_legacy', 'rename_column'];
const QUERY_NAMES = ['orders', 'payments', 'users', 'sessions'];

const MINUTE = 60_000;

export class ChangeFactory {
  private seq = 0;
  private prNumber = 100;
  private prId = 1_800_000_000;
  private deploymentId = 2_100_000_000;
  private checkId = 31_000_000_000;
  private migrationSeq = 40;

  constructor(private readonly rng: Rng) {}

  private sha(): string {
    return this.rng.hex(40);
  }

  private file(filename: string, min: number, max: number): FileChange {
    const additions = this.rng.int(min, max);
    return {
      filename,
      status: this.rng.chance(0.2) ? 'added' : 'modified',
      additions,
      deletions: this.rng.int(0, Math.max(1, Math.floor(additions * 0.6))),
    };
  }

  private files(kind: ChangeKind): { files: FileChange[]; title: string } {
    const r = this.rng;
    switch (kind.kind) {
      case 'code': {
        const mod = r.pick(MODULES);
        const files = [this.file(`services/${kind.service}/src/${mod}.ts`, 8, 160)];
        if (r.chance(0.6)) files.push(this.file(`services/${kind.service}/test/${mod}.spec.ts`, 5, 80));
        return { files, title: `${kind.service}: update ${mod}` };
      }
      case 'config': {
        const ext = r.chance(0.5) ? 'yaml' : 'env';
        const files = [this.file(`services/${kind.service}/config/${kind.service}.${ext}`, 1, 12)];
        return { files, title: `${kind.service}: tune ${ext} settings` };
      }
      case 'migration': {
        const name = r.pick(MIGRATION_NAMES);
        this.migrationSeq += 1;
        const id = String(this.migrationSeq).padStart(4, '0');
        const files = [this.file(`db/migrations/${id}_${name}.sql`, 6, 70)];
        return { files, title: `db: migration ${id}_${name}` };
      }
      case 'db-query': {
        const q = r.pick(QUERY_NAMES);
        const files = [this.file(`services/database/src/queries/${q}.sql.ts`, 10, 90)];
        if (r.chance(0.5)) {
          this.migrationSeq += 1;
          const id = String(this.migrationSeq).padStart(4, '0');
          files.push(this.file(`db/migrations/${id}_${q}_index.sql`, 4, 30));
        }
        return { files, title: `database: rewrite ${q} query` };
      }
      case 'docs':
        return { files: [this.file(r.pick(['README.md', 'docs/runbook.md', 'docs/oncall.md']), 2, 40)], title: 'docs: update' };
      case 'shared-config':
        return { files: [this.file('deploy/config/feature-flags.yaml', 1, 6)], title: 'deploy: toggle feature flag' };
    }
  }

  /**
   * Creates a change deployed at `deployAt` (epoch ms). `ciFailureRate` and
   * `ciSkipRate` control how often one CI check fails or is skipped.
   */
  create(kind: ChangeKind, deployAt: number, ciFailureRate: number, ciSkipRate: number): Change {
    const r = this.rng;
    this.seq += 1;
    this.prNumber += 1;
    this.prId += r.int(1, 5000);
    this.deploymentId += r.int(1, 500);
    const { files, title } = this.files(kind);
    const mergedAt = deployAt - r.int(3, 15) * MINUTE - r.int(0, 59) * 1000;
    const openedAt = mergedAt - r.int(20, 360) * MINUTE - r.int(0, 59) * 1000;
    const author = r.pick(AUTHORS);
    const branch = `${author}/${title.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}-${this.prNumber}`;

    const bad = r.chance(ciFailureRate) ? 'failure' : r.chance(ciSkipRate) ? 'skipped' : null;
    const badIndex = bad ? r.int(0, 2) : -1;
    const checks: CheckRun[] = ['build', 'test', 'lint'].map((name, i) => {
      this.checkId += r.int(1, 900);
      const startedAt = openedAt + r.int(10, 60) * 1000;
      return {
        id: this.checkId,
        name,
        conclusion: i === badIndex ? (bad as CheckConclusion) : 'success',
        startedAt,
        completedAt: startedAt + r.int(30, 400) * 1000,
      };
    });

    return {
      key: `chg_${String(this.seq).padStart(3, '0')}`,
      prNumber: this.prNumber,
      prId: this.prId,
      title,
      author,
      branch,
      files,
      headSha: this.sha(),
      mergeSha: this.sha(),
      openedAt,
      mergedAt,
      deployAt,
      deploymentId: this.deploymentId,
      checks,
    };
  }
}
