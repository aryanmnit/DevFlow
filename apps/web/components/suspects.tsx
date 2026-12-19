import { fmtNum, relative, shortSha } from '@/lib/format';
import { SIGNALS, type Signal, type Suspect } from '@/lib/types';

export const SIGNAL_LABEL: Record<Signal, string> = {
  temporal: 'Temporal',
  service_overlap: 'Service overlap',
  change_risk: 'Change risk',
  blast_radius: 'Blast radius',
  historical: 'Historical',
};

export const SIGNAL_COLOR: Record<Signal, string> = {
  temporal: 'bg-blue-500',
  service_overlap: 'bg-emerald-500',
  change_risk: 'bg-amber-500',
  blast_radius: 'bg-violet-500',
  historical: 'bg-slate-500',
};

/** Stacked bar: each segment is a signal's contribution (weight x raw); full width = score 1.0. */
function ContributionBar({ suspect, threshold }: { suspect: Suspect; threshold: number | null }) {
  const signals = suspect.breakdown.signals ?? {};
  return (
    <div className="relative h-3 w-full rounded bg-slate-100">
      <div className="flex h-3 overflow-hidden rounded">
        {SIGNALS.map((k) => {
          const c = signals[k]?.contribution ?? 0;
          return c > 0 ? <div key={k} className={SIGNAL_COLOR[k]} style={{ width: `${c * 100}%` }} title={`${SIGNAL_LABEL[k]} ${c.toFixed(3)}`} /> : null;
        })}
      </div>
      {threshold !== null && (
        <div className="absolute -top-1 h-5 border-l-2 border-dashed border-red-500" style={{ left: `${threshold * 100}%` }} title={`threshold ${threshold}`} />
      )}
    </div>
  );
}

export function SignalLegend() {
  return (
    <div className="flex flex-wrap gap-3 text-xs text-slate-600">
      {SIGNALS.map((k) => (
        <span key={k} className="flex items-center gap-1">
          <span className={`h-2.5 w-2.5 rounded-sm ${SIGNAL_COLOR[k]}`} />
          {SIGNAL_LABEL[k]}
        </span>
      ))}
      <span className="flex items-center gap-1">
        <span className="h-3 border-l-2 border-dashed border-red-500" /> threshold
      </span>
    </div>
  );
}

export function SuspectList({ suspects, onsetAt, threshold }: { suspects: Suspect[]; onsetAt: string | null; threshold: number | null }) {
  return (
    <ol className="space-y-4">
      {suspects.map((s, i) => {
        const ch = s.breakdown.change ?? {};
        const rank = s.breakdown.rank ?? i + 1;
        return (
          <li key={s.id} className="rounded border border-slate-200 p-3">
            <div className="mb-2 flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <span className="text-sm font-semibold">#{rank}</span>
              <span className="text-sm">
                {ch.pr_number ? `PR #${ch.pr_number}` : 'Deployment'} {s.prTitle && <span className="text-slate-700">{s.prTitle}</span>}
              </span>
              <span className="font-mono text-xs text-slate-500">{shortSha(s.sha ?? ch.sha)}</span>
              <span className="text-xs text-slate-500">{s.actor ?? ch.author ?? ''}</span>
              <span className="text-xs text-slate-500">{relative(s.startedAt ?? ch.started_at, onsetAt)}</span>
              <span className="ml-auto text-sm">
                score <span className="font-semibold">{fmtNum(s.score, 3)}</span>
              </span>
            </div>
            <ContributionBar suspect={s} threshold={threshold} />
            <table className="mt-2 w-full text-xs text-slate-600">
              <tbody>
                {SIGNALS.map((k) => {
                  const e = s.breakdown.signals?.[k];
                  return (
                    <tr key={k}>
                      <td className="w-36 py-0.5">
                        <span className={`mr-1.5 inline-block h-2 w-2 rounded-sm ${SIGNAL_COLOR[k]}`} />
                        {SIGNAL_LABEL[k]}
                      </td>
                      <td className="w-20 text-right font-mono">{e ? `+${e.contribution.toFixed(3)}` : '-'}</td>
                      <td className="pl-3 text-slate-400">{e ? `${e.raw.toFixed(2)} x ${e.weight}` : ''}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {ch.files && ch.files.length > 0 && (
              <details className="mt-2 text-xs">
                <summary className="cursor-pointer text-slate-500">
                  {ch.files.length} files, {ch.lines_changed ?? '?'} lines
                  {ch.failed_checks?.length ? `, failed checks: ${ch.failed_checks.join(', ')}` : ''}
                  {ch.skipped_checks?.length ? `, skipped checks: ${ch.skipped_checks.join(', ')}` : ''}
                </summary>
                <ul className="mt-1 font-mono text-slate-600">
                  {ch.files.map((f) => (
                    <li key={f}>{f}</li>
                  ))}
                </ul>
              </details>
            )}
          </li>
        );
      })}
    </ol>
  );
}
