import type { Change } from './signals';

/** A deployments row joined with its event. */
export interface DeploymentCandidate {
  deploymentId: string;
  eventId: string;
  sha: string;
  startedAt: number;
  payload: unknown;
}

/** An events row related to the deployment's sha (pull_request, push, check_run). */
export interface RelatedEvent {
  type: string;
  occurredAt: number;
  actor: string | null;
  payload: unknown;
}

const FAILED = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure']);

function rec(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Newest first, so the latest pull_request / check_run state wins. */
function newestFirst(events: readonly RelatedEvent[], type: string): RelatedEvent[] {
  return events.filter((e) => e.type === type).sort((a, b) => b.occurredAt - a.occurredAt);
}

/** head.sha values of the pull requests merged as (or deployed at) `sha`; check runs report these. */
export function pullRequestHeadShas(events: readonly RelatedEvent[]): string[] {
  const out = new Set<string>();
  for (const e of newestFirst(events, 'pull_request')) {
    const h = str(rec(rec(rec(e.payload)?.pull_request)?.head)?.sha);
    if (h) out.add(h);
  }
  return [...out];
}

/**
 * Builds the engine's view of a deployment from its related events.
 * Files and line counts come from pull_request.files (falling back to the
 * PR's additions/deletions, then to push commit file lists). Author is the
 * PR author, else the push head commit author, else the pusher. Each check
 * name's latest conclusion counts.
 */
export function buildChange(d: DeploymentCandidate, related: readonly RelatedEvent[]): Change {
  const prs = newestFirst(related, 'pull_request').map((e) => rec(rec(e.payload)?.pull_request)).filter((p) => p !== null);
  const pushes = newestFirst(related, 'push').map((e) => rec(e.payload)).filter((p) => p !== null);

  const pr = prs.find((p) => Array.isArray(p.files)) ?? prs[0] ?? null;
  const files = new Set<string>();
  let lines = 0;
  if (pr && Array.isArray(pr.files)) {
    for (const f of pr.files) {
      const r = rec(f);
      const name = str(r?.filename);
      if (name) files.add(name);
      lines += num(r?.changes) ?? (num(r?.additions) ?? 0) + (num(r?.deletions) ?? 0);
    }
  }
  if (pr && lines === 0) lines = (num(pr.additions) ?? 0) + (num(pr.deletions) ?? 0);
  if (files.size === 0) {
    for (const p of pushes) {
      for (const c of Array.isArray(p.commits) ? p.commits : []) {
        const cr = rec(c);
        for (const k of ['added', 'modified', 'removed']) {
          for (const f of Array.isArray(cr?.[k]) ? (cr[k] as unknown[]) : []) if (str(f)) files.add(f as string);
        }
      }
    }
  }

  const push = pushes[0] ?? null;
  const author =
    str(rec(pr?.user)?.login) ??
    str(rec(rec(push?.head_commit)?.author)?.username) ??
    str(rec(push?.pusher)?.name) ??
    null;

  const latest = new Map<string, string>();
  for (const e of newestFirst(related, 'check_run')) {
    const cr = rec(rec(e.payload)?.check_run);
    const name = str(cr?.name);
    const conclusion = str(cr?.conclusion);
    if (name && conclusion && !latest.has(name)) latest.set(name, conclusion);
  }
  const failedChecks = [...latest].filter(([, c]) => FAILED.has(c)).map(([n]) => n).sort();
  const skippedChecks = [...latest].filter(([, c]) => c === 'skipped').map(([n]) => n).sort();

  return {
    eventId: d.eventId,
    deploymentId: d.deploymentId,
    sha: d.sha,
    startedAt: d.startedAt,
    author,
    prNumber: num(pr?.number),
    files: [...files].sort(),
    linesChanged: lines,
    failedChecks,
    skippedChecks,
  };
}
