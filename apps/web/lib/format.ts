export function fmtTime(iso: string | null | undefined): string {
  if (!iso) return '-';
  const d = new Date(iso);
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
}

export function fmtClock(ms: number): string {
  return new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false });
}

export function fmtPct(v: number | null | undefined, digits = 2): string {
  return v === null || v === undefined ? '-' : `${(v * 100).toFixed(digits)}%`;
}

export function fmtMs(v: number | null | undefined): string {
  return v === null || v === undefined ? '-' : `${Math.round(v)} ms`;
}

export function fmtNum(v: number | null | undefined, digits = 2): string {
  return v === null || v === undefined ? '-' : v.toFixed(digits);
}

/** "6 min before" / "3 min after" relative to a reference time. */
export function relative(iso: string | null | undefined, refIso: string | null | undefined): string {
  if (!iso || !refIso) return '';
  const min = Math.round((Date.parse(refIso) - Date.parse(iso)) / 60_000);
  if (min === 0) return 'at onset';
  return min > 0 ? `${min} min before onset` : `${-min} min after onset`;
}

export function shortSha(sha: string | null | undefined): string {
  return sha ? sha.slice(0, 7) : '-';
}

export const METRIC_LABEL: Record<string, string> = {
  error_rate: 'Error rate',
  latency_p95_ms: 'P95 latency',
};

export function fmtMetric(metric: string | null | undefined, v: number | null | undefined): string {
  return metric === 'error_rate' ? fmtPct(v) : fmtMs(v);
}
