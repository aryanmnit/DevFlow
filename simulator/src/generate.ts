import * as fs from 'fs';
import * as path from 'path';
import { DATA_DIR, loadServices } from './config';
import { DEFAULT_SEED, DEFAULT_START, generate } from './generator';

/** Writes the generated dataset to `dir`. Returns the written file names. */
export function writeDataset(dir: string, seed: number, start: string): string[] {
  const files = generate(loadServices(), { seed, start });
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, contents] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), contents, 'utf8');
  }
  return Object.keys(files);
}

function argValue(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const seedArg = argValue(args, '--seed');
  const seed = seedArg === undefined ? DEFAULT_SEED : Number(seedArg);
  if (!Number.isSafeInteger(seed) || seed < 0) {
    console.error('--seed must be a non-negative integer');
    process.exit(1);
  }
  const start = argValue(args, '--start') ?? DEFAULT_START;
  const out = argValue(args, '--out') ?? DATA_DIR;
  const names = writeDataset(out, seed, start);
  console.log(`seed=${seed} start=${start} wrote ${names.join(', ')} to ${out}`);
}
