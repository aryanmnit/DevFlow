import { Badge } from '@/components/ui';
import { fmtTime, shortSha } from '@/lib/format';
import type { IncidentDetail, Suspect } from '@/lib/types';

const CONFIDENCE_COLOR = { low: 'slate', medium: 'amber', high: 'blue' } as const;

/** Turns citation ids like "evt_162" into something readable ("#1 a1b2c3d"). */
function citeLabel(id: string, suspects: Suspect[], anomalyId: string | null): string {
  const m = /^evt_(\d+)$/.exec(id);
  if (m) {
    const s = suspects.find((x) => x.eventId === m[1]);
    if (s) return `#${s.breakdown.rank ?? '?'} ${shortSha(s.sha)}`;
    return `event ${m[1]}`;
  }
  if (anomalyId !== null && id === `anom_${anomalyId}`) return 'anomaly';
  return id;
}

export function SummaryCard({ incident }: { incident: IncidentDetail }) {
  const s = incident.summary;
  if (!s) return <p className="text-sm text-slate-500">No AI summary yet.</p>;
  const j = s.json;
  const anomalyId = incident.anomaly?.id ?? null;
  const label = (id: string) => citeLabel(id, incident.suspects, anomalyId);
  return (
    <div className="space-y-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <Badge color={CONFIDENCE_COLOR[j.confidence] ?? 'slate'}>confidence: {j.confidence}</Badge>
        {!s.validated && <Badge color="amber">unverified</Badge>}
        <span className="text-xs text-slate-400">
          {s.model} · {fmtTime(s.createdAt)}
        </span>
      </div>
      {!s.validated && (
        <p className="rounded bg-amber-50 p-2 text-xs text-amber-800">
          This summary cites ids that are not in the retrieved evidence. Treat it with caution and rely on the ranking above.
        </p>
      )}
      <p>{j.summary}</p>
      <div>
        <h3 className="text-xs font-medium uppercase text-slate-500">Likely suspect</h3>
        <p>
          {j.likely_cause.suspect_id ? <span className="font-medium">{label(j.likely_cause.suspect_id)}</span> : <span className="font-medium">none</span>}
          {' - '}
          {j.likely_cause.reasoning}
        </p>
      </div>
      {j.evidence.length > 0 && (
        <div>
          <h3 className="text-xs font-medium uppercase text-slate-500">Evidence</h3>
          <ul className="list-disc space-y-1 pl-5">
            {j.evidence.map((e, i) => (
              <li key={i}>
                {e.claim}{' '}
                {e.cites.map((c) => (
                  <span key={c} className="mr-1 rounded bg-slate-100 px-1 font-mono text-xs text-slate-600">
                    {label(c)}
                  </span>
                ))}
              </li>
            ))}
          </ul>
        </div>
      )}
      {j.unknowns.length > 0 && (
        <div>
          <h3 className="text-xs font-medium uppercase text-slate-500">Unknowns</h3>
          <ul className="list-disc pl-5">
            {j.unknowns.map((u, i) => (
              <li key={i}>{u}</li>
            ))}
          </ul>
        </div>
      )}
      {j.next_steps.length > 0 && (
        <div>
          <h3 className="text-xs font-medium uppercase text-slate-500">Next steps</h3>
          <ul className="list-disc pl-5">
            {j.next_steps.map((n, i) => (
              <li key={i}>{n}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
