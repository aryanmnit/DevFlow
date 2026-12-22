'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { api, API_URL } from './api';
import { getToken } from './auth';
import type { Service } from './types';

/** idle: the user can see no repositories, so there is nothing to subscribe to. */
export type LiveStatus = 'connecting' | 'live' | 'offline' | 'idle';

const LiveContext = createContext<{ status: LiveStatus; lastUpdate: string | null }>({ status: 'offline', lastUpdate: null });

export const useLive = () => useContext(LiveContext);

interface UpdateMessage {
  type: 'update';
  update:
    | { type: 'incident' | 'suspects' | 'summary'; repoId: string; incidentId: string; at: string }
    | { type: 'event'; repoId: string; eventId: string; deliveryId: string; at: string };
}

/**
 * Keeps one WebSocket to /stream open, subscribes to every repository the
 * user can see, and refetches the affected queries when the worker publishes
 * an update. Reconnects with backoff; refetches everything after a reconnect
 * in case updates were missed.
 */
export function LiveUpdates({ children }: { children: ReactNode }) {
  const client = useQueryClient();
  const [status, setStatus] = useState<LiveStatus>('connecting');
  const [lastUpdate, setLastUpdate] = useState<string | null>(null);
  const services = useQuery({ queryKey: ['services'], queryFn: () => api<Service[]>('/services') });
  const repos = [...new Set((services.data ?? []).map((s) => s.repoId))].sort();
  const reposKey = repos.join(',');
  const reposRef = useRef<string[]>(repos);
  reposRef.current = repos;

  const noRepos = services.isSuccess && reposKey === '';
  useEffect(() => {
    if (noRepos) setStatus('idle');
  }, [noRepos]);

  useEffect(() => {
    if (!reposKey) return;
    let ws: WebSocket | null = null;
    let stopped = false;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const connect = () => {
      const token = getToken();
      if (!token || stopped) return;
      setStatus('connecting');
      const url = `${API_URL.replace(/^http/, 'ws')}/stream`;
      // The JWT travels as the second subprotocol; browsers cannot set headers here.
      ws = new WebSocket(url, ['devflow.jwt', token]);
      ws.onopen = () => {
        if (attempt > 0) void client.invalidateQueries();
        attempt = 0;
        ws?.send(JSON.stringify({ type: 'subscribe', repos: reposRef.current }));
      };
      ws.onmessage = (ev) => {
        let msg: unknown;
        try {
          msg = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        const m = msg as { type?: string };
        if (m.type === 'subscribed') setStatus('live');
        if (m.type !== 'update') return;
        const { update } = msg as UpdateMessage;
        setLastUpdate(update.at);
        if (update.type === 'event') {
          void client.invalidateQueries({ queryKey: ['deployments'] });
          void client.invalidateQueries({ queryKey: ['analytics'] });
          return;
        }
        void client.invalidateQueries({ queryKey: ['incidents'] });
        void client.invalidateQueries({ queryKey: ['incident', update.incidentId] });
        void client.invalidateQueries({ queryKey: ['services'] });
        void client.invalidateQueries({ queryKey: ['analytics'] });
      };
      ws.onclose = () => {
        setStatus('offline');
        if (stopped) return;
        attempt++;
        timer = setTimeout(connect, Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5)));
      };
    };

    connect();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      ws?.close();
    };
  }, [client, reposKey]);

  return <LiveContext.Provider value={{ status, lastUpdate }}>{children}</LiveContext.Provider>;
}
