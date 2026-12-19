'use client';

import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { Card, ErrorText, Loading } from '@/components/ui';
import { api, qs } from '@/lib/api';
import { fmtNum, fmtPct } from '@/lib/format';
import type { Analytics, Service } from '@/lib/types';

function Stat({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="rounded-lg border border-slate-200 bg-white p-4">
      <p className="text-xs uppercase text-slate-500">{label}</p>
      <p className="mt-1 text-2xl font-semibold">{value}</p>
      {note && <p className="mt-1 text-xs text-slate-500">{note}</p>}
    </div>
  );
}

/** <input type="date"> value to an ISO bound: start of day for "from", end of day for "to" (UTC). */
const bound = (date: string, end: boolean) => (date ? `${date}T${end ? '23:59:59.999' : '00:00:00.000'}Z` : '');

export default function AnalyticsPage() {
  const [repo, setRepo] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const services = useQuery({ queryKey: ['services'], queryFn: () => api<Service[]>('/services') });
  const repos = [...new Map((services.data ?? []).map((s) => [s.repoId, s.repo])).entries()];
  const query = qs({ repo, from: bound(from, false), to: bound(to, true) });
  const analytics = useQuery({ queryKey: ['analytics', query], queryFn: () => api<Analytics>(`/analytics${query}`) });
  const a = analytics.data;

  return (
    <div className="space-y-4">
      <h1 className="text-lg font-semibold">Analytics</h1>
      <div className="flex flex-wrap items-end gap-3 text-sm">
        <label className="flex flex-col gap-1">
          <span className="text-slate-500">Repository</span>
          <select className="rounded border border-slate-300 bg-white px-2 py-1" value={repo} onChange={(e) => setRepo(e.target.value)}>
            <option value="">All</option>
            {repos.map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-slate-500">From (UTC)</span>
          <input type="date" className="rounded border border-slate-300 bg-white px-2 py-1" value={from} onChange={(e) => setFrom(e.target.value)} />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-slate-500">To (UTC)</span>
          <input type="date" className="rounded border border-slate-300 bg-white px-2 py-1" value={to} onChange={(e) => setTo(e.target.value)} />
        </label>
        {(repo || from || to) && (
          <button className="text-slate-500 hover:text-slate-900" onClick={() => (setRepo(''), setFrom(''), setTo(''))}>
            Clear
          </button>
        )}
      </div>

      {analytics.isLoading ? (
        <Loading />
      ) : analytics.error ? (
        <ErrorText error={analytics.error} />
      ) : (
        a && (
          <>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
              <Stat
                label="Deployment frequency"
                value={a.deploymentFrequency.perDay === null ? '-' : `${fmtNum(a.deploymentFrequency.perDay)}/day`}
                note={`${a.deploymentFrequency.total} deployments over ${a.deploymentFrequency.days} days`}
              />
              <Stat
                label="Change failure rate"
                value={fmtPct(a.changeFailureRate.rate, 1)}
                note={`${a.changeFailureRate.failed} of ${a.changeFailureRate.total} deployments were an incident's top suspect at or above the threshold`}
              />
              <Stat
                label="PR review time"
                value={a.prReviewTime.medianHours === null ? '-' : `${fmtNum(a.prReviewTime.medianHours, 1)} h`}
                note={`median of ${a.prReviewTime.count} merged PRs (mean ${fmtNum(a.prReviewTime.meanHours, 1)} h), opened to merged`}
              />
              <Stat
                label="Incident resolution time"
                value={a.resolutionTime.medianMinutes === null ? '-' : `${fmtNum(a.resolutionTime.medianMinutes, 0)} min`}
                note={`median of ${a.resolutionTime.count} resolved (mean ${fmtNum(a.resolutionTime.meanMinutes, 0)} min), ${a.resolutionTime.unresolved} still open`}
              />
            </div>
            <Card title="Deployments per day (UTC)">
              {a.deploymentFrequency.daily.length === 0 ? (
                <p className="text-sm text-slate-500">No deployments in this range.</p>
              ) : (
                <ResponsiveContainer width="100%" height={220}>
                  <BarChart data={a.deploymentFrequency.daily} margin={{ top: 8, right: 16, bottom: 0, left: 0 }}>
                    <CartesianGrid stroke="#e2e8f0" strokeDasharray="3 3" />
                    <XAxis dataKey="date" fontSize={12} />
                    <YAxis allowDecimals={false} fontSize={12} width={32} />
                    <Tooltip />
                    <Bar dataKey="count" fill="#2563eb" isAnimationActive={false} />
                  </BarChart>
                </ResponsiveContainer>
              )}
            </Card>
            <p className="text-xs text-slate-500">Simulated data: these numbers describe the simulator, not a production system.</p>
          </>
        )
      )}
    </div>
  );
}
