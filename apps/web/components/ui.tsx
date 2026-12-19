import type { ReactNode } from 'react';

export function Card({ title, children, className = '', right }: { title?: string; children: ReactNode; className?: string; right?: ReactNode }) {
  return (
    <section className={`rounded-lg border border-slate-200 bg-white p-4 ${className}`}>
      {(title || right) && (
        <div className="mb-3 flex items-center justify-between">
          {title && <h2 className="text-sm font-medium text-slate-700">{title}</h2>}
          {right}
        </div>
      )}
      {children}
    </section>
  );
}

const BADGE = {
  red: 'bg-red-100 text-red-800',
  green: 'bg-emerald-100 text-emerald-800',
  amber: 'bg-amber-100 text-amber-800',
  slate: 'bg-slate-100 text-slate-700',
  blue: 'bg-blue-100 text-blue-800',
} as const;

export function Badge({ color = 'slate', children }: { color?: keyof typeof BADGE; children: ReactNode }) {
  return <span className={`inline-block rounded px-1.5 py-0.5 text-xs font-medium ${BADGE[color]}`}>{children}</span>;
}

export function StatusBadge({ status }: { status: 'open' | 'resolved' }) {
  return <Badge color={status === 'open' ? 'red' : 'green'}>{status === 'open' ? 'active' : 'resolved'}</Badge>;
}

export function Loading() {
  return <p className="text-sm text-slate-500">Loading...</p>;
}

export function ErrorText({ error }: { error: unknown }) {
  return <p className="text-sm text-red-700">{error instanceof Error ? error.message : 'Request failed'}</p>;
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="text-sm text-slate-500">{children}</p>;
}
