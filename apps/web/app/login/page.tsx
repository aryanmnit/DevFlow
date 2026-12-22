'use client';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { API_URL } from '@/lib/api';
import { decodeToken, isExpired, setToken } from '@/lib/auth';

/** Messages for the API's /login?error=<code> redirects (apps/api auth.controller.ts). */
const LOGIN_ERRORS: Record<string, string> = {
  denied: 'GitHub sign-in was cancelled.',
  state: 'The sign-in link expired or was not started here. Try again.',
  github: 'GitHub did not accept the sign-in. Try again.',
  server: 'DevFlow could not complete the sign-in. Try again later.',
};

export default function LoginPage() {
  const router = useRouter();
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const code = new URLSearchParams(window.location.search).get('error');
    if (code) setError(LOGIN_ERRORS[code] ?? 'Sign-in failed.');
  }, []);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const token = value.trim();
    const info = decodeToken(token);
    if (!info) return setError('That does not look like a DevFlow JWT.');
    if (isExpired(info)) return setError('That token has expired.');
    setToken(token);
    router.replace('/');
  };

  return (
    <main className="mx-auto mt-24 max-w-lg px-4">
      <h1 className="mb-6 text-xl font-semibold">DevFlow</h1>
      <a
        href={`${API_URL}/auth/github/login`}
        className="block rounded bg-slate-900 px-4 py-2 text-center text-sm text-white hover:bg-slate-700"
      >
        Sign in with GitHub
      </a>
      {error && <p className="mt-3 text-sm text-red-700">{error}</p>}
      <details className="mt-8 text-sm">
        <summary className="cursor-pointer text-slate-600">Local development: paste a JWT</summary>
        <p className="my-3 text-slate-600">
          Mint one with <code className="rounded bg-slate-100 px-1">pnpm mint-dev-jwt --role admin</code>. The API refuses
          these tokens when <code className="rounded bg-slate-100 px-1">AUTH_DEV_TOKENS=false</code>.
        </p>
        <form onSubmit={submit} className="space-y-3">
          <textarea
            className="h-32 w-full rounded border border-slate-300 bg-white p-2 font-mono text-xs"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder="eyJhbGciOiJIUzI1NiIs..."
            aria-label="JWT"
            autoComplete="off"
            spellCheck={false}
          />
          <button className="rounded border border-slate-300 px-4 py-2 text-sm hover:bg-slate-50">Sign in with token</button>
        </form>
      </details>
    </main>
  );
}
