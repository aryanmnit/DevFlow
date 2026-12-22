'use client';
import { useQuery } from '@tanstack/react-query';
import { api } from './api';
import type { Role } from './types';

export interface Me {
  sub: string;
  role: Role;
  repos: string[] | null;
  exp: number | null;
}

/**
 * The caller as the API sees them now. For GitHub logins the role comes from
 * the users table, so it can differ from the role inside the stored JWT.
 * Only used to show or hide controls; the API checks every request.
 */
export function useMe() {
  return useQuery({ queryKey: ['me'], queryFn: () => api<Me>('/me'), staleTime: 60_000 });
}
