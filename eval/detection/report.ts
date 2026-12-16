import * as fs from 'fs';
import * as path from 'path';
import { DEFAULT_OPTIONS, loadDetectOptions, type DetectOptions } from '@devflow/detector';

export const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
export const BENCHMARKS_MD = path.join(REPO_ROOT, 'docs', 'benchmarks.md');
export const GROUND_TRUTH = path.join(REPO_ROOT, 'simulator', 'data', 'ground_truth.json');
export const RESULTS_DIR = path.join(REPO_ROOT, 'eval', 'detection', 'results');
/** Seed the default detector settings were tuned on. Other seeds are held out. */
export const TUNING_SEED = 42;

export function requireDatabaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('DATABASE_URL is required');
    process.exit(1);
  }
  return url;
}

export function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/** Detector options from the same env vars the detector reads. */
export function detectorOptions(): DetectOptions {
  return loadDetectOptions(process.env);
}

export function optionsTable(o: DetectOptions): string {
  const rows: [string, string, number, number][] = [
    ['DETECTOR_WINDOW_MS', 'Trailing baseline window', o.windowMs, DEFAULT_OPTIONS.windowMs],
    ['DETECTOR_MIN_WINDOW_POINTS', 'Minimum points in the window', o.minWindowPoints, DEFAULT_OPTIONS.minWindowPoints],
    ['DETECTOR_THRESHOLD', 'Score threshold', o.threshold, DEFAULT_OPTIONS.threshold],
    ['DETECTOR_MIN_CONSECUTIVE', 'Consecutive points above threshold', o.minConsecutive, DEFAULT_OPTIONS.minConsecutive],
    ['DETECTOR_MERGE_GAP_POINTS', 'Max gap merged into one anomaly', o.mergeGapPoints, DEFAULT_OPTIONS.mergeGapPoints],
    ['DETECTOR_MAD_FLOOR_RATIO', 'MAD floor, relative to median', o.madFloorRatio, DEFAULT_OPTIONS.madFloorRatio],
    ['DETECTOR_MAD_FLOOR_ABS', 'MAD floor, absolute', o.madFloorAbs, DEFAULT_OPTIONS.madFloorAbs],
  ];
  return [
    '| Setting | Meaning | Value | Default |',
    '|---|---|---:|---:|',
    ...rows.map(([k, m, v, d]) => `| \`${k}\` | ${m} | ${v} | ${d} |`),
  ].join('\n');
}

const HEADER = `# Benchmarks

Measured results only. All numbers below come from the **synthetic** simulator
dataset and are not production performance. Each section is rewritten by the
script named in it.
`;

/** Replaces the section between <!-- name:start --> and <!-- name:end --> markers. */
export function writeSection(name: string, body: string): void {
  const start = `<!-- ${name}:start -->`;
  const end = `<!-- ${name}:end -->`;
  const block = `${start}\n${body.trim()}\n${end}`;
  let doc = fs.existsSync(BENCHMARKS_MD) ? fs.readFileSync(BENCHMARKS_MD, 'utf8') : HEADER;
  const i = doc.indexOf(start);
  const j = doc.indexOf(end);
  if (i >= 0 && j > i) doc = doc.slice(0, i) + block + doc.slice(j + end.length);
  else doc = `${doc.trimEnd()}\n\n${block}\n`;
  fs.mkdirSync(path.dirname(BENCHMARKS_MD), { recursive: true });
  fs.writeFileSync(BENCHMARKS_MD, doc);
}
