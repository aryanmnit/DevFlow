import * as fs from 'fs';
import * as path from 'path';
import { parse } from 'yaml';
import { ConfigError } from '../config';

export const SIGNALS = ['temporal', 'service_overlap', 'change_risk', 'blast_radius', 'historical'] as const;
export type Signal = (typeof SIGNALS)[number];

export const RISK_FACTORS = ['lines', 'migration', 'config', 'failed_check', 'skipped_check'] as const;
export type RiskFactor = (typeof RISK_FACTORS)[number];

export interface ChangeRiskConfig {
  factors: Record<RiskFactor, number>;
  linesCap: number;
  migrationPatterns: string[];
  configPatterns: string[];
}

export interface CorrelationConfig {
  weights: Record<Signal, number>;
  changeRisk: ChangeRiskConfig;
  blastDecay: number;
  historyMs: number;
  /** CORRELATION_LOOKBACK_MS, default 2 h: deployments started in [onset - lookback, onset]. */
  lookbackMs: number;
  /** CORRELATION_TAU_MS, default 15 min: temporal decay constant. */
  tauMs: number;
  /** CORRELATION_THRESHOLD, default 0.3: below this top score the answer is "no deployment". */
  threshold: number;
}

export const DEFAULT_LOOKBACK_MS = 2 * 60 * 60_000;
export const DEFAULT_TAU_MS = 15 * 60_000;
export const DEFAULT_THRESHOLD = 0.3;
/** config/correlation-weights.yaml at the repo root; same depth from src/ and dist/. */
export const DEFAULT_WEIGHTS_PATH = path.resolve(__dirname, '..', '..', '..', '..', 'config', 'correlation-weights.yaml');

const SUM_TOLERANCE = 1e-9;
const FILE = 'correlation-weights.yaml';

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function fail(reason: string): never {
  throw new ConfigError('CORRELATION_WEIGHTS_PATH', `(${FILE}): ${reason}`);
}

function weightMap<K extends string>(raw: unknown, keys: readonly K[], where: string): Record<K, number> {
  if (!isRecord(raw)) fail(`${where} must be a mapping`);
  const out = {} as Record<K, number>;
  for (const k of keys) {
    const v = raw[k];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) fail(`${where}.${k} must be a number in [0, 1]`);
    out[k] = v;
  }
  const extra = Object.keys(raw).filter((k) => !(keys as readonly string[]).includes(k));
  if (extra.length) fail(`${where} has unknown keys: ${extra.join(', ')}`);
  assertSumsToOne(out, where);
  return out;
}

/** Throws ConfigError unless the values sum to 1 (within 1e-9). */
export function assertSumsToOne(weights: Readonly<Record<string, number>>, where = 'weights'): void {
  const sum = Object.values(weights).reduce((s, w) => s + w, 0);
  if (Math.abs(sum - 1) > SUM_TOLERANCE) fail(`${where} must sum to 1 (got ${sum})`);
}

function stringList(raw: unknown, where: string): string[] {
  if (!Array.isArray(raw) || !raw.every((s) => typeof s === 'string' && s.length > 0)) fail(`${where} must be a list of strings`);
  return raw as string[];
}

function positive(raw: unknown, where: string): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) fail(`${where} must be a positive number`);
  return raw;
}

export function parseWeightsYaml(text: string): Pick<CorrelationConfig, 'weights' | 'changeRisk' | 'blastDecay' | 'historyMs'> {
  let doc: unknown;
  try {
    doc = parse(text);
  } catch {
    fail('is not valid YAML');
  }
  if (!isRecord(doc)) fail('must be a mapping');
  const weights = weightMap(doc.weights, SIGNALS, 'weights');
  const cr = isRecord(doc.change_risk) ? doc.change_risk : fail('change_risk must be a mapping');
  const blast = isRecord(doc.blast_radius) ? doc.blast_radius : fail('blast_radius must be a mapping');
  const hist = isRecord(doc.historical) ? doc.historical : fail('historical must be a mapping');
  const decay = positive(blast.decay, 'blast_radius.decay');
  if (decay >= 1) fail('blast_radius.decay must be below 1');
  return {
    weights,
    changeRisk: {
      factors: weightMap(cr.factors, RISK_FACTORS, 'change_risk.factors'),
      linesCap: positive(cr.lines_cap, 'change_risk.lines_cap'),
      migrationPatterns: stringList(cr.migration_patterns, 'change_risk.migration_patterns'),
      configPatterns: stringList(cr.config_patterns, 'change_risk.config_patterns'),
    },
    blastDecay: decay,
    historyMs: positive(hist.history_days, 'historical.history_days') * 24 * 60 * 60_000,
  };
}

function envNumber(env: NodeJS.ProcessEnv, name: string, fallback: number, ok: (n: number) => boolean, reason: string): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw.trim());
  if (!Number.isFinite(n) || !ok(n)) throw new ConfigError(name, reason);
  return n;
}

/** Reads the weights file and env settings. Throws ConfigError if any weight set does not sum to 1. */
export function loadCorrelationConfig(env: NodeJS.ProcessEnv): CorrelationConfig {
  const file = env.CORRELATION_WEIGHTS_PATH?.trim() || DEFAULT_WEIGHTS_PATH;
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    fail('file could not be read');
  }
  const posInt = (n: number) => Number.isSafeInteger(n) && n >= 1;
  return {
    ...parseWeightsYaml(text),
    lookbackMs: envNumber(env, 'CORRELATION_LOOKBACK_MS', DEFAULT_LOOKBACK_MS, posInt, 'must be a positive integer'),
    tauMs: envNumber(env, 'CORRELATION_TAU_MS', DEFAULT_TAU_MS, posInt, 'must be a positive integer'),
    threshold: envNumber(env, 'CORRELATION_THRESHOLD', DEFAULT_THRESHOLD, (n) => n >= 0 && n <= 1, 'must be a number in [0, 1]'),
  };
}
