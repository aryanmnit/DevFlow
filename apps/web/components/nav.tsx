'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { clearToken, decodeToken, getToken } from '@/lib/auth';
import { useLive } from '@/lib/live';

const LINKS = [
  { href: '/', label: 'Overview' },
  { href: '/incidents', label: 'Incidents' },
  { href: '/analytics', label: 'Analytics' },
  { href: '/dlq', label: 'Dead letters' },
];

const STATUS_STYLE = {
  live: 'bg-emerald-500',
  connecting: 'bg-amber-400',
  offline: 'bg-slate-400',
} as const;

export function Nav() {
  const pathname = usePathname();
  const { status } = useLive();
  const token = getToken();
  const info = token ? decodeToken(token) : null;
  return (
    <header className="border-b border-slate-200 bg-white">
      <div className="mx-auto flex max-w-7xl items-center gap-6 px-4 py-3">
        <span className="font-semibold">DevFlow</span>
        <nav className="flex gap-4 text-sm">
          {LINKS.map((l) => {
            const active = l.href === '/' ? pathname === '/' : pathname.startsWith(l.href);
            return (
              <Link key={l.href} href={l.href} className={active ? 'font-medium text-slate-900' : 'text-slate-500 hover:text-slate-900'}>
                {l.label}
              </Link>
            );
          })}
        </nav>
        <div className="ml-auto flex items-center gap-4 text-sm text-slate-500">
          <span className="flex items-center gap-1.5" title="WebSocket status">
            <span className={`h-2 w-2 rounded-full ${STATUS_STYLE[status]}`} />
            {status}
          </span>
          {info && (
            <span>
              {info.sub} ({info.role})
            </span>
          )}
          <button
            className="text-slate-500 hover:text-slate-900"
            onClick={() => {
              clearToken();
              window.location.assign('/login');
            }}
          >
            Sign out
          </button>
        </div>
      </div>
    </header>
  );
}
