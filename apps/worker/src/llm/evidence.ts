import { redactSecrets } from './redact';

/** What the store loads for one incident. Suspects are in rank order. */
export interface RawIncident {
  incidentId: string;
  service: string;
  metric: string;
  openedAt: Date;
  /** The anomaly that opened the incident. */
  anomaly: { id: string; score: number; onsetAt: Date; evidence: Record<string, unknown> } | null;
  suspects: { eventId: string; score: number; breakdown: Record<string, unknown> }[];
  /** Latest pull_request event for each of the top suspects, keyed by the suspect's event id. */
  pullRequests: Map<string, { eventId: string; pullRequest: Record<string, unknown> }>;
  /** service id -> name, for the repository. */
  services: Map<string, string>;
  /** Log lines from the incident window. None are collected yet. */
  logs: string[];
}

export interface EvidenceSuspect {
  id: string;
  rank: number;
  score: number;
  /** suspects.breakdown with change.files moved into the untrusted block. */
  breakdown: Record<string, unknown>;
  pull_request: { id: string; number: number | null; untrusted_ref: string } | null;
}

export interface TimelineEntry {
  at: string;
  kind: 'deployment' | 'anomaly_onset';
  id: string;
  sha?: string;
  services?: string[];
  score?: number;
}

/** Text from outside DevFlow (PR authors, diffs, logs). Redacted and truncated. */
export interface UntrustedBlock {
  ref: string;
  source: 'pull_request' | 'logs';
  about: string | null;
  content: string;
  truncated: boolean;
}

export interface IncidentEvidence {
  incident: { service: string; metric: string; opened_at: string };
  threshold: number | null;
  anomaly: Record<string, unknown> | null;
  suspects: EvidenceSuspect[];
  timeline: TimelineEntry[];
  untrusted: UntrustedBlock[];
}

export interface CitationAllowList {
  /** Every id that may appear in evidence[].cites. */
  all: Set<string>;
  /** Ids that may be likely_cause.suspect_id. */
  suspects: Set<string>;
}

export const TOP_SUSPECTS = 3;
export const LIMITS = {
  title: 300,
  body: 4000,
  files: 50,
  patch: 1500,
  patchBudget: 6000,
  timeline: 25,
  logLines: 50,
  logLine: 500,
};

export const eventCitation = (eventId: string) => `evt_${eventId}`;
export const anomalyCitation = (anomalyId: string) => `anom_${anomalyId}`;
/** evt_123 -> "123"; null for other ids. */
export function eventIdFromCitation(id: string | null): string | null {
  const m = id === null ? null : /^evt_(\d+)$/.exec(id);
  return m ? m[1]! : null;
}

const rec = (v: unknown): Record<string, unknown> | null =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function clip(s: string, max: number): { text: string; truncated: boolean } {
  return s.length > max ? { text: `${s.slice(0, max)}\n[truncated ${s.length - max} chars]`, truncated: true } : { text: s, truncated: false };
}

function serviceNames(v: unknown, services: Map<string, string>): string[] {
  return Array.isArray(v) ? v.map((id) => services.get(String(id)) ?? `service ${String(id)}`) : [];
}

function pullRequestText(pr: Record<string, unknown>): { content: string; truncated: boolean } {
  let truncated = false;
  const take = (s: string, max: number) => {
    const c = clip(redactSecrets(s).text, max);
    truncated ||= c.truncated;
    return c.text;
  };
  const lines = [`title: ${take(str(pr.title) ?? '', LIMITS.title)}`, 'body:', take(str(pr.body) ?? '', LIMITS.body), 'files (pull_request.files):'];
  const files = Array.isArray(pr.files) ? pr.files.map(rec).filter((f) => f !== null) : [];
  if (files.length === 0) lines.push('(none listed)');
  if (files.length > LIMITS.files) truncated = true;
  let budget = LIMITS.patchBudget;
  for (const f of files.slice(0, LIMITS.files)) {
    const stats = `${str(f.status) ?? 'changed'}, +${num(f.additions) ?? 0}/-${num(f.deletions) ?? 0}`;
    lines.push(`- ${take(str(f.filename) ?? '?', 300)} (${stats})`);
    const patch = str(f.patch);
    if (patch === null) continue;
    if (budget <= 0) {
      truncated = true;
      lines.push('  diff: [omitted, diff budget used]');
      continue;
    }
    const diff = take(patch, Math.min(LIMITS.patch, budget));
    budget -= diff.length;
    lines.push('  diff:', ...diff.split('\n').map((l) => `  ${l}`));
  }
  if (files.length > LIMITS.files) lines.push(`[${files.length - LIMITS.files} more files omitted]`);
  return { content: lines.join('\n'), truncated };
}

/**
 * Builds the evidence for the copilot: the opening anomaly, the top 3
 * suspects with their breakdowns, each one's pull request (title, body,
 * pull_request.files with truncated diffs), the deployment timeline, and
 * logs. Untrusted text is redacted here. The allow-list holds exactly the
 * ids that appear in this evidence.
 */
export function buildEvidence(raw: RawIncident): { evidence: IncidentEvidence; allow: CitationAllowList } {
  const allow: CitationAllowList = { all: new Set(), suspects: new Set() };
  const untrusted: UntrustedBlock[] = [];

  let anomaly: Record<string, unknown> | null = null;
  if (raw.anomaly) {
    const e = raw.anomaly.evidence;
    const id = anomalyCitation(raw.anomaly.id);
    allow.all.add(id);
    anomaly = {
      id,
      service: raw.service,
      metric: raw.metric,
      score: raw.anomaly.score,
      onset_at: raw.anomaly.onsetAt.toISOString(),
      baseline: e.baseline ?? null,
      observed: e.observed ?? null,
      threshold: e.threshold ?? null,
      end_at: e.end_at ?? null,
      ongoing: e.ongoing ?? null,
      evidence_window: e.window ?? null,
    };
  }

  const threshold = num(raw.suspects[0]?.breakdown.threshold);
  const suspects: EvidenceSuspect[] = raw.suspects.slice(0, TOP_SUSPECTS).map((s, i) => {
    const id = eventCitation(s.eventId);
    allow.all.add(id);
    allow.suspects.add(id);
    const change = rec(s.breakdown.change) ?? {};
    const { files: _files, ...changeRest } = change;
    const breakdown = {
      ...s.breakdown,
      change: { ...changeRest, services: serviceNames(change.service_ids, raw.services) },
    };
    const pr = raw.pullRequests.get(s.eventId);
    let pull_request: EvidenceSuspect['pull_request'] = null;
    if (pr) {
      const prId = eventCitation(pr.eventId);
      allow.all.add(prId);
      const ref = `pr-${prId}`;
      const text = pullRequestText(pr.pullRequest);
      untrusted.push({ ref, source: 'pull_request', about: prId, content: text.content, truncated: text.truncated });
      pull_request = { id: prId, number: num(pr.pullRequest.number), untrusted_ref: ref };
    }
    return { id, rank: num(s.breakdown.rank) ?? i + 1, score: s.score, breakdown, pull_request };
  });

  const deployments: TimelineEntry[] = raw.suspects.map((s) => {
    const change = rec(s.breakdown.change) ?? {};
    return {
      at: str(change.started_at) ?? '',
      kind: 'deployment',
      id: eventCitation(s.eventId),
      sha: str(change.sha) ?? undefined,
      services: serviceNames(change.service_ids, raw.services),
      score: s.score,
    };
  });
  const timeline = deployments
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .slice(0, LIMITS.timeline);
  for (const t of timeline) allow.all.add(t.id);
  if (anomaly) timeline.push({ at: String(anomaly.onset_at), kind: 'anomaly_onset', id: String(anomaly.id) });
  timeline.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));

  if (raw.logs.length > 0) {
    const lines = raw.logs.slice(0, LIMITS.logLines).map((l) => clip(redactSecrets(l).text, LIMITS.logLine).text);
    untrusted.push({ ref: 'logs', source: 'logs', about: null, content: lines.join('\n'), truncated: raw.logs.length > LIMITS.logLines });
  }

  return {
    evidence: {
      incident: { service: raw.service, metric: raw.metric, opened_at: raw.openedAt.toISOString() },
      threshold,
      anomaly,
      suspects,
      timeline,
      untrusted,
    },
    allow,
  };
}
