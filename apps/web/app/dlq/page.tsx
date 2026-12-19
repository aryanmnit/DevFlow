'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Badge, Card, Empty, ErrorText, Loading } from '@/components/ui';
import { api } from '@/lib/api';
import { decodeToken, getToken } from '@/lib/auth';
import { fmtTime } from '@/lib/format';
import type { DeadLetter } from '@/lib/types';

export default function DlqPage() {
  const client = useQueryClient();
  const token = getToken();
  const isAdmin = token ? decodeToken(token)?.role === 'admin' : false;
  const letters = useQuery({ queryKey: ['dlq'], queryFn: () => api<DeadLetter[]>('/dlq') });
  const replay = useMutation({
    mutationFn: (id: string) => api<{ status: string }>(`/dlq/${encodeURIComponent(id)}/replay`, { method: 'POST' }),
    onSettled: () => client.invalidateQueries({ queryKey: ['dlq'] }),
  });

  return (
    <div className="space-y-4">
      <h1 className="text-lg font-semibold">Dead-letter queue</h1>
      {replay.error && <ErrorText error={replay.error} />}
      <Card>
        {letters.isLoading ? (
          <Loading />
        ) : letters.error ? (
          <ErrorText error={letters.error} />
        ) : letters.data!.length === 0 ? (
          <Empty>No failed events.</Empty>
        ) : (
          <table className="w-full text-sm">
            <thead className="text-left text-slate-500">
              <tr>
                <th className="py-1 font-normal">#</th>
                <th className="font-normal">Event</th>
                <th className="font-normal">Error</th>
                <th className="font-normal">Attempts</th>
                <th className="font-normal">Failed</th>
                <th className="font-normal" />
              </tr>
            </thead>
            <tbody>
              {letters.data!.map((d) => (
                <tr key={d.id} className="border-t border-slate-100 align-top">
                  <td className="py-1.5">{d.id}</td>
                  <td>
                    {d.type ?? '-'} <span className="font-mono text-xs text-slate-500">{d.deliveryId ?? ''}</span>
                  </td>
                  <td className="max-w-md truncate" title={d.error}>
                    {d.error}
                  </td>
                  <td>{d.attempts}</td>
                  <td>{fmtTime(d.failedAt)}</td>
                  <td className="text-right">
                    {d.replayedAt ? (
                      <Badge color="green">replayed {fmtTime(d.replayedAt)}</Badge>
                    ) : isAdmin && d.eventId ? (
                      <button
                        className="rounded border border-slate-300 px-2 py-0.5 text-xs hover:bg-slate-50 disabled:opacity-50"
                        disabled={replay.isPending}
                        onClick={() => replay.mutate(d.id)}
                      >
                        Replay
                      </button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
      {!isAdmin && <p className="text-xs text-slate-500">Replay needs the admin role.</p>}
    </div>
  );
}
