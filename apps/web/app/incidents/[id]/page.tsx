'use client';

import { useMutation, useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { MetricChart, type Marker } from '@/components/metric-chart';
import { SignalLegend, SuspectList } from '@/components/suspects';
import { SummaryCard } from '@/components/summary';
import { Badge, Card, Empty, ErrorText, Loading, StatusBadge } from '@/components/ui';
import { api, qs } from '@/lib/api';
import { decodeToken, getToken } from '@/lib/auth';
import { fmtMetric, fmtNum, fmtTime, METRIC_LABEL, relative, shortSha } from '@/lib/format';
import type { Deployment, IncidentDetail, MetricsResponse } from '@/lib/types';

const MIN = 60_000;

function Timeline({ incident, deployments }: { incident: IncidentDetail; deployments: Deployment[] }) {
  const onset = incident.anomaly?.onsetAt ?? incident.openedAt;
  const rankByEvent = new Map(incident.suspects.map((s) => [s.eventId, s.breakdown.rank]));
  const items = [
    ...deployments.map((d) => ({
      t: d.startedAt ?? '',
      kind: 'deploy' as const,
      text: `${d.prNumber ? `PR #${d.prNumber} ${d.prTitle ?? ''}` : 'Deployment'} (${shortSha(d.sha)})`,
      rank: rankByEvent.get(d.eventId),
    })),
    { t: onset, kind: 'onset' as const, text: `Anomaly onset: ${METRIC_LABEL[incident.metric ?? ''] ?? incident.metric} on ${incident.service}`, rank: undefined },
    ...(incident.resolvedAt ? [{ t: incident.resolvedAt, kind: 'resolved' as const, text: 'Incident resolved', rank: undefined }] : []),
  ]
    .filter((i) => i.t)
    .sort((a, b) => Date.parse(a.t) - Date.parse(b.t));
  return (
    <ol className="relative space-y-2 border-l border-slate-200 pl-4 text-sm">
      {items.map((i, n) => (
        <li key={n} className="relative">
          <span
            className={`absolute -left-[21px] top-1.5 h-2.5 w-2.5 rounded-full ${
              i.kind === 'onset' ? 'bg-red-500' : i.kind === 'resolved' ? 'bg-emerald-500' : i.rank ? 'bg-blue-500' : 'bg-slate-300'
            }`}
          />
          <span className="mr-2 text-slate-500">{fmtTime(i.t)}</span>
          <span className={i.kind === 'onset' ? 'font-medium text-red-700' : ''}>{i.text}</span>
          {i.rank !== undefined && <span className="ml-2"><Badge color="blue">suspect #{i.rank}</Badge></span>}
          {i.kind === 'deploy' && <span className="ml-2 text-xs text-slate-400">{relative(i.t, onset)}</span>}
        </li>
      ))}
    </ol>
  );
}

function EngineAnswer({ incident }: { incident: IncidentDetail }) {
  if (incident.answer === 'deployment') {
    return (
      <p className="text-sm">
        Engine answer: <span className="font-medium">deployment</span> (top score {fmtNum(incident.topScore, 3)}, threshold {incident.threshold})
      </p>
    );
  }
  return (
    <div className="rounded bg-slate-100 p-3 text-sm">
      <p className="font-medium">Engine answer: no deployment</p>
      <p className="text-slate-600">
        {incident.suspects.length === 0
          ? 'No deployment started in the lookback window before the onset.'
          : `The top suspect scores ${fmtNum(incident.topScore, 3)}, below the threshold of ${incident.threshold}. The ranking is shown for reference.`}
      </p>
    </div>
  );
}

export default function IncidentPage() {
  const { id } = useParams<{ id: string }>();
  const token = getToken();
  const isAdmin = token ? decodeToken(token)?.role === 'admin' : false;
  const incident = useQuery({ queryKey: ['incident', id], queryFn: () => api<IncidentDetail>(`/incidents/${encodeURIComponent(id)}`) });
  const inc = incident.data;
  const onsetMs = inc ? Date.parse(inc.anomaly?.onsetAt ?? inc.openedAt) : null;
  const endMs = inc && onsetMs !== null ? Math.max(onsetMs + 45 * MIN, inc.resolvedAt ? Date.parse(inc.resolvedAt) + 15 * MIN : 0) : null;

  const metrics = useQuery({
    enabled: onsetMs !== null,
    queryKey: ['metrics', 'incident', id, onsetMs, endMs],
    queryFn: () =>
      api<MetricsResponse>(
        `/metrics${qs({ service: inc!.serviceId, from: new Date(onsetMs! - 60 * MIN).toISOString(), to: new Date(endMs!).toISOString() })}`,
      ),
  });
  const deployments = useQuery({
    enabled: onsetMs !== null,
    queryKey: ['deployments', 'incident', id, onsetMs],
    queryFn: () =>
      api<Deployment[]>(
        `/deployments${qs({ repo: inc!.repoId, from: new Date(onsetMs! - 120 * MIN).toISOString(), to: new Date(onsetMs! + 30 * MIN).toISOString() })}`,
      ),
  });
  const summarize = useMutation({
    mutationFn: () => api<{ status: string }>(`/incidents/${encodeURIComponent(id)}/summarize`, { method: 'POST' }),
  });

  if (incident.isLoading) return <Loading />;
  if (incident.error || !inc) return <ErrorText error={incident.error} />;

  const markers: Marker[] = [];
  if (onsetMs !== null) markers.push({ t: onsetMs, label: 'onset' });
  for (const s of inc.suspects.slice(0, 3)) {
    const t = s.startedAt ? Date.parse(s.startedAt) : NaN;
    if (Number.isFinite(t) && t >= onsetMs! - 60 * MIN) markers.push({ t, label: `#${s.breakdown.rank ?? ''}`, color: '#2563eb' });
  }
  const metric = inc.anomaly?.metric ?? inc.metric ?? 'error_rate';

  return (
    <div className="space-y-6">
      <div>
        <Link href="/incidents" className="text-sm text-slate-500 hover:text-slate-900">
          ← Incidents
        </Link>
        <div className="mt-1 flex flex-wrap items-center gap-3">
          <h1 className="text-lg font-semibold">
            Incident #{inc.id}: {inc.service} {METRIC_LABEL[metric] ?? metric}
          </h1>
          <StatusBadge status={inc.status} />
        </div>
        <p className="text-sm text-slate-500">
          {inc.repo} · opened {fmtTime(inc.openedAt)}
          {inc.resolvedAt && ` · resolved ${fmtTime(inc.resolvedAt)}`}
          {inc.anomaly?.evidence?.baseline !== undefined &&
            ` · baseline ${fmtMetric(metric, inc.anomaly.evidence.baseline)}, observed ${fmtMetric(metric, inc.anomaly.evidence.observed)}`}
          {inc.anomaly && ` · anomaly score ${fmtNum(inc.anomaly.score, 1)}`}
        </p>
      </div>

      <Card title={`${METRIC_LABEL[metric] ?? metric} around the onset`}>
        {metrics.isLoading ? <Loading /> : metrics.error ? <ErrorText error={metrics.error} /> : <MetricChart points={metrics.data?.points ?? []} metric={metric} height={260} markers={markers} />}
      </Card>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-5">
        <Card title="Ranked suspects" className="lg:col-span-3" right={<SignalLegend />}>
          <div className="mb-3">
            <EngineAnswer incident={inc} />
          </div>
          {inc.suspects.length === 0 ? <Empty>No candidate deployments.</Empty> : <SuspectList suspects={inc.suspects} onsetAt={inc.anomaly?.onsetAt ?? inc.openedAt} threshold={inc.threshold} />}
        </Card>

        <div className="space-y-6 lg:col-span-2">
          <Card
            title="AI investigation"
            right={
              isAdmin && (
                <button
                  className="rounded border border-slate-300 px-2 py-0.5 text-xs hover:bg-slate-50 disabled:opacity-50"
                  disabled={summarize.isPending}
                  onClick={() => summarize.mutate()}
                >
                  {summarize.isPending ? 'Queuing...' : summarize.isSuccess ? 'Queued' : 'Regenerate'}
                </button>
              )
            }
          >
            {summarize.error && <ErrorText error={summarize.error} />}
            <SummaryCard incident={inc} />
          </Card>

          <Card title="Deployment timeline">
            {deployments.isLoading ? <Loading /> : deployments.error ? <ErrorText error={deployments.error} /> : <Timeline incident={inc} deployments={deployments.data ?? []} />}
          </Card>
        </div>
      </div>
    </div>
  );
}
