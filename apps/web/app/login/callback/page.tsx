'use client';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { decodeToken, isExpired, setToken } from '@/lib/auth';

/**
 * End of the GitHub login. The API redirects here with the JWT in the URL
 * fragment (#token=...), which the browser never sends to a server. The
 * fragment is removed from the address bar and history before anything else.
 */
export default function LoginCallbackPage() {
  const router = useRouter();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const token = new URLSearchParams(window.location.hash.slice(1)).get('token') ?? '';
    window.history.replaceState(null, '', window.location.pathname);
    const info = decodeToken(token);
    if (!info || isExpired(info)) {
      setFailed(true);
      return;
    }
    setToken(token);
    router.replace('/');
  }, [router]);

  return (
    <main className="mx-auto mt-24 max-w-lg px-4 text-sm text-slate-600">
      {failed ? (
        <p>
          Sign-in failed. <a className="text-blue-700 hover:underline" href="/login">Try again</a>.
        </p>
      ) : (
        <p>Signing in...</p>
      )}
    </main>
  );
}
