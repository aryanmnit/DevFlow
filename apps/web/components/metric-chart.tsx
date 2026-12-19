'use client';

import { CartesianGrid, Legend, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { fmtClock, fmtMetric } from '@/lib/format';
import type { MetricPoint } from '@/lib/types';

const COLORS = ['#2563eb', '#dc2626', '#059669', '#d97706', '#7c3aed', '#0891b2', '#db2777', '#4b5563'];

export interface Marker {
  t: number;
  label: string;
  color?: string;
}

/** One line per service for a single metric. Pivoted to rows keyed by time. */
export function MetricChart({
  points,
  metric,
  height = 220,
  markers = [],
}: {
  points: MetricPoint[];
  metric: string;
  height?: number;
  markers?: Marker[];
}) {
  const series = [...new Set(points.filter((p) => p.metric === metric).map((p) => p.service))].sort();
  const rows = new Map<number, Record<string, number>>();
  for (const p of points) {
    if (p.metric !== metric) continue;
    const t = Date.parse(p.time);
    const row = rows.get(t) ?? { t };
    row[p.service] = p.value;
    rows.set(t, row);
  }
  const data = [...rows.values()].sort((a, b) => a.t! - b.t!);
  if (data.length === 0) return <p className="text-sm text-slate-500">No data in this range.</p>;
  return (
    <ResponsiveContainer width="100%" height={height}>
      <LineChart data={data} margin={{ top: 8, right: 16, bottom: 0, left: 8 }}>
        <CartesianGrid stroke="#e2e8f0" strokeDasharray="3 3" />
        <XAxis dataKey="t" type="number" domain={['dataMin', 'dataMax']} scale="time" tickFormatter={fmtClock} fontSize={12} />
        <YAxis
          fontSize={12}
          width={64}
          tickFormatter={(v: number) => (metric === 'error_rate' ? `${(v * 100).toFixed(1)}%` : `${Math.round(v)}`)}
        />
        <Tooltip
          labelFormatter={(v) => new Date(Number(v)).toLocaleString()}
          formatter={(v) => fmtMetric(metric, typeof v === 'number' ? v : Number(v))}
        />
        {series.length > 1 && <Legend wrapperStyle={{ fontSize: 12 }} />}
        {series.map((s, i) => (
          <Line key={s} type="monotone" dataKey={s} stroke={COLORS[i % COLORS.length]} dot={false} strokeWidth={1.5} isAnimationActive={false} />
        ))}
        {markers.map((m, i) => (
          <ReferenceLine
            key={`${m.t}-${i}`}
            x={m.t}
            stroke={m.color ?? '#dc2626'}
            strokeDasharray={m.color ? '4 3' : undefined}
            label={{ value: m.label, position: 'insideTopLeft', fontSize: 11, fill: m.color ?? '#dc2626' }}
          />
        ))}
      </LineChart>
    </ResponsiveContainer>
  );
}
