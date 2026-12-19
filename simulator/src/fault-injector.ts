import type { Change, ChangeFactory, ChangeKind } from './changes';
import type { ServiceConfig } from './config';
import type { Rng } from './rng';

export type MetricName = 'error_rate' | 'latency_p95_ms';

export const SCENARIO_TYPES = [
  'bad_deployment',
  'slow_db_query',
  'config_error',
  'dependency_failure',
  'harmless_deployment',
  'competing_deployments',
] as const;
export type ScenarioType = (typeof SCENARIO_TYPES)[number];

/**
 * A metric distortion on one service. For error_rate, `target` is the absolute
 * error rate at full intensity. For latency_p95_ms, it is a multiplier.
 */
export interface Fault {
  service: string;
  metric: MetricName;
  target: number;
  onset: number;
  rampMs: number;
  end: number;
  recoverMs: number;
}

export interface Scenario {
  id: string;
  type: ScenarioType;
  slotStart: number;
  slotEnd: number;
  changes: Change[];
  causalChangeKey: string | null;
  /** Changes deployed close to the incident that did not cause it. */
  decoyChangeKeys: string[];
  affectedService: string | null;
  affectedMetric: MetricName | null;
  causalService: string | null;
  faults: Fault[];
  description: string;
}

const MINUTE = 60_000;
const APP_SERVICES = ['payment', 'user', 'order'];

export interface InjectContext {
  rng: Rng;
  factory: ChangeFactory;
  services: ServiceConfig[];
}

function dependentsOf(name: string, services: ServiceConfig[]): string[] {
  return services.filter((s) => s.depends_on.includes(name)).map((s) => s.name);
}

function fault(
  rng: Rng,
  service: string,
  metric: MetricName,
  target: number,
  onset: number,
  durationMin: [number, number],
): Fault {
  const end = onset + rng.int(durationMin[0], durationMin[1]) * MINUTE;
  return { service, metric, target, onset, rampMs: rng.int(30, 150) * 1000, end, recoverMs: rng.int(60, 240) * 1000 };
}

/** Harmless changes deployed early in the slot, before the main event. */
function background(ctx: InjectContext, slotStart: number): Change[] {
  const { rng, factory } = ctx;
  const out: Change[] = [];
  const n = rng.int(1, 2);
  for (let i = 0; i < n; i++) {
    const roll = rng.next();
    const kind: ChangeKind =
      roll < 0.55
        ? { kind: 'code', service: rng.pick(APP_SERVICES) }
        : roll < 0.7
          ? { kind: 'docs' }
          : roll < 0.8
            ? { kind: 'shared-config' }
            : roll < 0.9
              ? { kind: 'migration' }
              : { kind: 'config', service: rng.pick(APP_SERVICES) };
    const at = slotStart + rng.int(5, 55) * MINUTE + rng.int(0, 59) * 1000;
    out.push(factory.create(kind, at, 0.05, 0.05));
  }
  return out;
}

/**
 * Builds one labeled scenario in [slotStart, slotStart + slotMs). The main
 * deployment lands 65-76 minutes into the slot and any fault ends before
 * the slot closes, so metrics return to baseline between scenarios.
 */
export function injectScenario(
  ctx: InjectContext,
  id: string,
  type: ScenarioType,
  slotStart: number,
  slotMs: number,
  variant: number,
): Scenario {
  const { rng, factory, services } = ctx;
  const changes = background(ctx, slotStart);
  const decoys: string[] = [];
  const deployAt = slotStart + rng.int(65, 75) * MINUTE + rng.int(0, 59) * 1000;
  const lag = rng.int(2, 8) * MINUTE + rng.int(0, 59) * 1000;
  const base: Omit<Scenario, 'causalChangeKey' | 'affectedService' | 'affectedMetric' | 'causalService' | 'faults' | 'description'> = {
    id,
    type,
    slotStart,
    slotEnd: slotStart + slotMs,
    changes,
    decoyChangeKeys: decoys,
  };

  switch (type) {
    case 'bad_deployment': {
      const svc = rng.pick(APP_SERVICES);
      const c = factory.create({ kind: 'code', service: svc }, deployAt, 0.3, 0.2);
      changes.push(c);
      const onset = deployAt + lag;
      return {
        ...base,
        causalChangeKey: c.key,
        affectedService: svc,
        affectedMetric: 'error_rate',
        causalService: svc,
        faults: [
          fault(rng, svc, 'error_rate', rng.float(0.04, 0.09), onset, [12, 25]),
          fault(rng, svc, 'latency_p95_ms', rng.float(1.1, 1.3), onset, [12, 25]),
        ],
        description: `Code change to ${svc} raises its error rate.`,
      };
    }
    case 'slow_db_query': {
      const kind: ChangeKind = variant % 2 === 0 ? { kind: 'migration' } : { kind: 'db-query' };
      const c = factory.create(kind, deployAt, 0.15, 0.25);
      changes.push(c);
      const onset = deployAt + lag;
      const primary = fault(rng, 'database', 'latency_p95_ms', rng.float(5, 10), onset, [12, 25]);
      const downstream = dependentsOf('database', services).map((s) => ({
        ...primary,
        service: s,
        target: rng.float(1.8, 3),
      }));
      return {
        ...base,
        causalChangeKey: c.key,
        affectedService: 'database',
        affectedMetric: 'latency_p95_ms',
        causalService: 'database',
        faults: [primary, ...downstream],
        description: 'Database change slows queries; dependents see higher latency.',
      };
    }
    case 'config_error': {
      const svc = rng.pick(APP_SERVICES);
      const c = factory.create({ kind: 'config', service: svc }, deployAt, 0.1, 0.4);
      changes.push(c);
      const onset = deployAt + rng.int(30, 120) * 1000;
      const f = fault(rng, svc, 'error_rate', rng.float(0.15, 0.35), onset, [10, 20]);
      f.rampMs = rng.int(10, 30) * 1000;
      return {
        ...base,
        causalChangeKey: c.key,
        affectedService: svc,
        affectedMetric: 'error_rate',
        causalService: svc,
        faults: [f],
        description: `Bad configuration in ${svc} causes request failures.`,
      };
    }
    case 'dependency_failure': {
      const upstream = variant % 2 === 0 ? 'user' : 'database';
      const affected = rng.pick(dependentsOf(upstream, services).filter((s) => s !== 'database'));
      const onset = deployAt + lag;
      // Variant 3: an infrastructure outage with no causal deployment; a
      // harmless deploy to the affected service lands just before it.
      let causal: Change | null = null;
      if (variant === 3) {
        const decoy = factory.create({ kind: 'code', service: affected }, deployAt, 0.05, 0.05);
        changes.push(decoy);
        decoys.push(decoy.key);
      } else {
        causal = factory.create(
          upstream === 'database' ? { kind: 'db-query' } : { kind: 'code', service: upstream },
          deployAt,
          0.2,
          0.2,
        );
        changes.push(causal);
      }
      const up = fault(rng, upstream, 'error_rate', rng.float(0.3, 0.6), onset, [10, 20]);
      const down = { ...up, service: affected, target: rng.float(0.05, 0.12) };
      return {
        ...base,
        causalChangeKey: causal ? causal.key : null,
        // The upstream fails first and hardest, so the incident opens there;
        // `affected` is a downstream dependent (same as slow_db_query).
        affectedService: upstream,
        affectedMetric: 'error_rate',
        causalService: upstream,
        faults: [up, down],
        description: causal
          ? `Change to upstream ${upstream} breaks it; ${affected} fails downstream.`
          : `Upstream ${upstream} becomes unavailable (no deployment); ${affected} fails downstream.`,
      };
    }
    case 'harmless_deployment': {
      const kind: ChangeKind =
        variant % 2 === 0 ? { kind: 'code', service: rng.pick(APP_SERVICES) } : { kind: 'migration' };
      const c = factory.create(kind, deployAt, 0.05, 0.1);
      changes.push(c);
      decoys.push(c.key);
      return {
        ...base,
        causalChangeKey: null,
        affectedService: null,
        affectedMetric: null,
        causalService: null,
        faults: [],
        description: 'Deployment with no metric impact.',
      };
    }
    case 'competing_deployments': {
      const svc = rng.pick(APP_SERVICES);
      const gap = rng.int(2, 6) * MINUTE + rng.int(0, 59) * 1000;
      // Half the time the decoy deploys after the cause, closer to onset.
      const decoyLater = variant % 2 === 0;
      const causalAt = decoyLater ? deployAt : deployAt + gap;
      const decoyAt = decoyLater ? deployAt + gap : deployAt;
      const decoySvc = rng.chance(0.5) ? svc : rng.pick(APP_SERVICES.filter((s) => s !== svc));
      const causalKind: ChangeKind = rng.chance(0.5) ? { kind: 'code', service: svc } : { kind: 'config', service: svc };
      const causal = factory.create(causalKind, causalAt, 0.2, 0.2);
      const decoy = factory.create({ kind: 'code', service: decoySvc }, decoyAt, 0.1, 0.1);
      changes.push(...[causal, decoy].sort((a, b) => a.deployAt - b.deployAt));
      decoys.push(decoy.key);
      const onset = Math.max(causalAt, decoyAt) + rng.int(1, 4) * MINUTE + rng.int(0, 59) * 1000;
      return {
        ...base,
        causalChangeKey: causal.key,
        affectedService: svc,
        affectedMetric: 'error_rate',
        causalService: svc,
        faults: [fault(rng, svc, 'error_rate', rng.float(0.04, 0.12), onset, [12, 25])],
        description: `Two deploys ${Math.round(gap / MINUTE)} min apart; only the ${causalKind.kind} change to ${svc} is causal.`,
      };
    }
  }
}
