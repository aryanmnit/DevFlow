'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { clearToken } from '@/lib/auth';
import { useMe } from '@/lib/me';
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
  idle: 'bg-slate-300',
} as const;

const STATUS_LABEL = { live: 'live', connecting: 'connecting', offline: 'offline', idle: 'no repositories' } as const;

export function Nav() {
  const pathname = usePathname();
  const { status } = useLive();
  const info = useMe().data;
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
          <span className="flex items-center gap-1.5" title={status === 'idle' ? 'You are not a member of any repository. An admin can grant access with pnpm grant-membership.' : 'WebSocket status'}>
            <span className={`h-2 w-2 rounded-full ${STATUS_STYLE[status]}`} />
            {STATUS_LABEL[status]}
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
