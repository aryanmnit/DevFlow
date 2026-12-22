'use client';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useState, type ReactNode } from 'react';
import { getToken } from '@/lib/auth';
import { LiveUpdates } from '@/lib/live';
import { Nav } from '@/components/nav';

export function Providers({ children }: { children: ReactNode }) {
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: { queries: { staleTime: 15_000, refetchOnWindowFocus: false, retry: 1 } },
      }),
  );
  const pathname = usePathname();
  const router = useRouter();
  const [ready, setReady] = useState(false);
  // /login and /login/callback (end of the GitHub login) work without a token.
  const isLogin = pathname === '/login' || pathname.startsWith('/login/');

  useEffect(() => {
    if (!isLogin && !getToken()) router.replace('/login');
    else setReady(true);
  }, [isLogin, router, pathname]);

  return (
    <QueryClientProvider client={client}>
      {isLogin ? (
        children
      ) : ready ? (
        <LiveUpdates>
          <Nav />
          <main className="mx-auto max-w-7xl px-4 py-6">{children}</main>
        </LiveUpdates>
      ) : null}
    </QueryClientProvider>
  );
}
