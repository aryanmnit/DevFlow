'use client';

import type { Role } from './types';

const KEY = 'devflow.jwt';

export interface TokenInfo {
  sub: string;
  role: Role;
  exp: number;
}

/**
 * Reads the claims of a JWT without verifying it. Only for display and for
 * deciding when to show the login page; the API verifies every request.
 */
export function decodeToken(token: string): TokenInfo | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const json = atob(parts[1]!.replace(/-/g, '+').replace(/_/g, '/'));
    const p = JSON.parse(json) as Record<string, unknown>;
    if (typeof p.sub !== 'string' || (p.role !== 'admin' && p.role !== 'viewer') || typeof p.exp !== 'number') return null;
    return { sub: p.sub, role: p.role, exp: p.exp };
  } catch {
    return null;
  }
}

export function isExpired(info: TokenInfo, nowMs = Date.now()): boolean {
  return info.exp * 1000 <= nowMs;
}

// Stored in localStorage (GitHub login and pasted dev tokens alike); sent as a
// bearer header, never as a cookie, so cross-site requests cannot use it.
export function getToken(): string | null {
  if (typeof window === 'undefined') return null;
  const t = window.localStorage.getItem(KEY);
  if (!t) return null;
  const info = decodeToken(t);
  if (!info || isExpired(info)) {
    window.localStorage.removeItem(KEY);
    return null;
  }
  return t;
}

export function setToken(token: string): void {
  window.localStorage.setItem(KEY, token);
}

export function clearToken(): void {
  window.localStorage.removeItem(KEY);
}
