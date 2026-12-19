'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { decodeToken, isExpired, setToken } from '@/lib/auth';

export default function LoginPage() {
  const router = useRouter();
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);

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
      <h1 className="mb-1 text-xl font-semibold">DevFlow</h1>
      <p className="mb-6 text-sm text-slate-600">
        Paste a JWT. For local use, mint one with <code className="rounded bg-slate-100 px-1">pnpm mint-dev-jwt --role admin</code>.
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
        {error && <p className="text-sm text-red-700">{error}</p>}
        <button className="rounded bg-slate-900 px-4 py-2 text-sm text-white hover:bg-slate-700">Sign in</button>
      </form>
    </main>
  );
}
