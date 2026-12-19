'use client';

import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { MetricChart } from '@/components/metric-chart';
import { Badge, Card, Empty, ErrorText, Loading } from '@/components/ui';
import { api, qs } from '@/lib/api';
import { fmtMs, fmtPct, fmtTime, shortSha } from '@/lib/format';
import type { Deployment, IncidentRow, MetricsResponse, Service } from '@/lib/types';

function ServiceCard({ s }: { s: Service }) {
  const status = s.lastMetricAt === null ? 'no data' : s.openIncidents > 0 ? 'incident' : 'healthy';
  return (
    <div className="rounded-lg border border-slate-200 bg-white p-4">
      <div className="mb-2 flex items-center justify-between">
        <span className="font-medium">{s.name}</span>
        <Badge color={status === 'healthy' ? 'green' : status === 'incident' ? 'red' : 'slate'}>{status}</Badge>
      </div>
      <dl className="grid grid-cols-2 gap-1 text-sm">
        <dt className="text-slate-500">Error rate</dt>
        <dd className="text-right">{fmtPct(s.errorRate)}</dd>
        <dt className="text-slate-500">P95 latency</dt>
        <dd className="text-right">{fmtMs(s.latencyP95Ms)}</dd>
        <dt className="text-slate-500">Active incidents</dt>
        <dd className="text-right">{s.openIncidents}</dd>
      </dl>
      <p className="mt-2 text-xs text-slate-400">
        {s.repo} · last point {fmtTime(s.lastMetricAt)}
      </p>
    </div>
  );
}

export default function OverviewPage() {
  const services = useQuery({ queryKey: ['services'], queryFn: () => api<Service[]>('/services') });
  // Default window: the 6 hours up to the latest stored point.
  const metrics = useQuery({ queryKey: ['metrics', 'overview'], queryFn: () => api<MetricsResponse>('/metrics'), refetchInterval: 30_000 });
  const deployments = useQuery({
    queryKey: ['deployments', 'recent'],
    queryFn: () => api<Deployment[]>(`/deployments${qs({ to: new Date().toISOString(), limit: 10 })}`),
  });
  const active = useQuery({ queryKey: ['incidents', 'open'], queryFn: () => api<IncidentRow[]>('/incidents?status=open') });

  return (
    <div className="space-y-6">
      <div className="flex items-baseline gap-4">
        <h1 className="text-lg font-semibold">Overview</h1>
        <span className="text-sm text-slate-500">
          {services.data?.length ?? '-'} services monitored · {active.data?.length ?? '-'} active incidents
        </span>
      </div>

      {services.isLoading ? (
        <Loading />
      ) : services.error ? (
        <ErrorText error={services.error} />
      ) : (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {services.data!.map((s) => (
            <ServiceCard key={s.id} s={s} />
          ))}
        </div>
      )}

      {active.data && active.data.length > 0 && (
        <Card title="Active incidents">
          <ul className="space-y-1 text-sm">
            {active.data.map((i) => (
              <li key={i.id}>
                <Link className="text-blue-700 hover:underline" href={`/incidents/${i.id}`}>
                  #{i.id} {i.service} {i.metric}
                </Link>{' '}
                <span className="text-slate-500">opened {fmtTime(i.openedAt)}</span>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {(['error_rate', 'latency_p95_ms'] as const).map((m) => (
          <Card
            key={m}
            title={m === 'error_rate' ? 'Error rate' : 'P95 latency (ms)'}
            right={metrics.data?.to && <span className="text-xs text-slate-400">{metrics.data.bucketSeconds}s buckets, to {fmtTime(metrics.data.to)}</span>}
          >
            {metrics.isLoading ? <Loading /> : metrics.error ? <ErrorText error={metrics.error} /> : <MetricChart points={metrics.data!.points} metric={m} />}
          </Card>
        ))}
      </div>

      <Card title="Recent deployments">
        {deployments.isLoading ? (
          <Loading />
        ) : deployments.error ? (
          <ErrorText error={deployments.error} />
        ) : deployments.data!.length === 0 ? (
          <Empty>No deployments.</Empty>
        ) : (
          <table className="w-full text-sm">
            <thead className="text-left text-slate-500">
              <tr>
                <th className="py-1 font-normal">Started</th>
                <th className="font-normal">Change</th>
                <th className="font-normal">Author</th>
                <th className="font-normal">SHA</th>
                <th className="font-normal">Status</th>
              </tr>
            </thead>
            <tbody>
              {deployments.data!.map((d) => (
                <tr key={d.id} className="border-t border-slate-100">
                  <td className="py-1">{fmtTime(d.startedAt)}</td>
                  <td>{d.prNumber ? `#${d.prNumber} ${d.prTitle ?? ''}` : '-'}</td>
                  <td>{d.actor ?? '-'}</td>
                  <td className="font-mono">{shortSha(d.sha)}</td>
                  <td>{d.status}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </div>
  );
}
