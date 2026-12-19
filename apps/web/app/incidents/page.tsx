'use client';

import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { useState } from 'react';
import { Badge, Card, Empty, ErrorText, Loading, StatusBadge } from '@/components/ui';
import { api } from '@/lib/api';
import { fmtNum, fmtTime, METRIC_LABEL } from '@/lib/format';
import type { IncidentRow } from '@/lib/types';

const TABS = [
  { key: 'open', label: 'Active' },
  { key: 'resolved', label: 'Resolved' },
  { key: 'all', label: 'All' },
] as const;

export default function IncidentsPage() {
  const [tab, setTab] = useState<(typeof TABS)[number]['key']>('open');
  const incidents = useQuery({
    queryKey: ['incidents', tab],
    queryFn: () => api<IncidentRow[]>(tab === 'all' ? '/incidents' : `/incidents?status=${tab}`),
  });

  return (
    <div className="space-y-4">
      <h1 className="text-lg font-semibold">Incidents</h1>
      <div className="flex gap-2 text-sm">
        {TABS.map((t) => (
          <button
            key={t.key}
            onClick={() => setTab(t.key)}
            className={`rounded px-3 py-1 ${tab === t.key ? 'bg-slate-900 text-white' : 'bg-white text-slate-700 ring-1 ring-slate-200'}`}
          >
            {t.label}
          </button>
        ))}
      </div>
      <Card>
        {incidents.isLoading ? (
          <Loading />
        ) : incidents.error ? (
          <ErrorText error={incidents.error} />
        ) : incidents.data!.length === 0 ? (
          <Empty>No incidents.</Empty>
        ) : (
          <table className="w-full text-sm">
            <thead className="text-left text-slate-500">
              <tr>
                <th className="py-1 font-normal">#</th>
                <th className="font-normal">Status</th>
                <th className="font-normal">Service</th>
                <th className="font-normal">Metric</th>
                <th className="font-normal">Opened</th>
                <th className="font-normal">Resolved</th>
                <th className="font-normal">Top suspect</th>
                <th className="font-normal">Summary</th>
              </tr>
            </thead>
            <tbody>
              {incidents.data!.map((i) => (
                <tr key={i.id} className="border-t border-slate-100">
                  <td className="py-1.5">
                    <Link className="text-blue-700 hover:underline" href={`/incidents/${i.id}`}>
                      {i.id}
                    </Link>
                  </td>
                  <td>
                    <StatusBadge status={i.status} />
                  </td>
                  <td>{i.service}</td>
                  <td>{METRIC_LABEL[i.metric ?? ''] ?? i.metric ?? '-'}</td>
                  <td>{fmtTime(i.openedAt)}</td>
                  <td>{fmtTime(i.resolvedAt)}</td>
                  <td>{i.answer === 'deployment' ? fmtNum(i.topScore) : <span className="text-slate-500">no deployment</span>}</td>
                  <td>
                    {i.summaryValidated === null ? (
                      '-'
                    ) : i.summaryValidated ? (
                      <Badge>{i.confidence ?? 'n/a'}</Badge>
                    ) : (
                      <Badge color="amber">unverified</Badge>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </div>
  );
}
