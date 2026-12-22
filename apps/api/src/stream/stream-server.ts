import type { IncomingMessage, Server } from 'http';
import type { Duplex } from 'stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import type { Authenticator } from '../auth/authenticator';
import { AuthError, type AuthUser, bearerToken, canAccessRepo } from '../auth/jwt';
import type { Update, UpdateSource } from './updates';

export const STREAM_PATH = '/stream';
/** Browsers cannot set headers on a WebSocket, so the JWT travels as a subprotocol: ['devflow.jwt', <token>]. */
export const JWT_PROTOCOL = 'devflow.jwt';
/** Close code sent when the token expires on an open connection. */
export const CLOSE_TOKEN_EXPIRED = 4001;
/** Close code sent when the user was deleted or dev tokens were disabled. */
export const CLOSE_UNAUTHORIZED = 4003;

const ID = /^[1-9][0-9]{0,18}$/;
const MAX_REPOS_PER_MESSAGE = 100;
const MAX_TIMER_MS = 2 ** 31 - 1;

export interface StreamServerOptions {
  authenticator: Pick<Authenticator, 'authenticate' | 'refresh'>;
  /** How often open connections re-read their memberships (default 60 s). */
  accessRefreshMs?: number;
  /** Allowed Origin values for browser clients; requests without Origin (non-browser) are allowed. */
  origins: string[];
  heartbeatMs?: number;
  now?: () => number;
}

interface Client {
  user: AuthUser;
  repos: Set<string>;
  alive: boolean;
  expiry: NodeJS.Timeout | null;
}

/** Client -> server messages. */
type ClientMessage = { type: 'subscribe' | 'unsubscribe'; repos: string[] };

function parseClientMessage(data: RawData): ClientMessage | null {
  let v: unknown;
  try {
    v = JSON.parse(data.toString());
  } catch {
    return null;
  }
  if (typeof v !== 'object' || v === null) return null;
  const o = v as Record<string, unknown>;
  if (o.type !== 'subscribe' && o.type !== 'unsubscribe') return null;
  if (
    !Array.isArray(o.repos) ||
    o.repos.length > MAX_REPOS_PER_MESSAGE ||
    !o.repos.every((r) => typeof r === 'string' && ID.test(r))
  ) {
    return null;
  }
  return { type: o.type, repos: o.repos as string[] };
}

/** The JWT from `Authorization: Bearer` or from the subprotocol list. */
export function tokenFromRequest(req: IncomingMessage): string | null {
  const fromHeader = bearerToken(req.headers.authorization);
  if (fromHeader) return fromHeader;
  const raw = req.headers['sec-websocket-protocol'];
  if (typeof raw !== 'string') return null;
  const parts = raw.split(',').map((p) => p.trim());
  const i = parts.indexOf(JWT_PROTOCOL);
  return i >= 0 && parts[i + 1] ? parts[i + 1]! : null;
}

function reject(socket: Duplex, status: 401 | 403 | 404 | 503, text: string): void {
  socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

/**
 * WebSocket endpoint at /stream. The JWT is checked during the HTTP upgrade
 * (401 before any WebSocket is opened). Clients then send
 * {"type":"subscribe","repos":["1"]} and receive worker updates for those
 * repositories only. Membership is re-checked on every subscribe message (for
 * GitHub login sessions, against the memberships table) and every
 * accessRefreshMs on open connections, which drops revoked repositories.
 */
export class StreamServer {
  private readonly wss: WebSocketServer;
  private readonly clients = new Map<WebSocket, Client>();
  private unsubscribe: (() => void) | null = null;
  private heartbeat: NodeJS.Timeout | null = null;
  private accessTimer: NodeJS.Timeout | null = null;
  private server: Server | null = null;
  private readonly now: () => number;

  constructor(
    private readonly source: UpdateSource,
    private readonly opts: StreamServerOptions,
  ) {
    this.now = opts.now ?? Date.now;
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: 4096,
      handleProtocols: (protocols) => (protocols.has(JWT_PROTOCOL) ? JWT_PROTOCOL : false),
    });
  }

  private readonly onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    const path = (req.url ?? '').split('?')[0];
    if (path !== STREAM_PATH) {
      reject(socket, 404, 'Not Found');
      return;
    }
    const origin = req.headers.origin;
    if (typeof origin === 'string' && !this.opts.origins.includes(origin)) {
      reject(socket, 403, 'Forbidden');
      return;
    }
    const token = tokenFromRequest(req);
    if (!token) {
      reject(socket, 401, 'Unauthorized');
      return;
    }
    this.opts.authenticator.authenticate(token, this.now()).then(
      (user) => {
        if (socket.destroyed) return;
        this.wss.handleUpgrade(req, socket, head, (ws) => this.onConnection(ws, user));
      },
      (err: unknown) => reject(socket, err instanceof AuthError ? 401 : 503, err instanceof AuthError ? 'Unauthorized' : 'Service Unavailable'),
    );
  };

  attach(server: Server): void {
    this.server = server;
    server.on('upgrade', this.onUpgrade);
    this.heartbeat = setInterval(() => this.ping(), this.opts.heartbeatMs ?? 30_000);
    this.heartbeat.unref();
    this.accessTimer = setInterval(() => void this.refreshAll(), this.opts.accessRefreshMs ?? 60_000);
    this.accessTimer.unref();
  }

  /** Number of open connections (for tests). */
  get size(): number {
    return this.clients.size;
  }

  async close(): Promise<void> {
    this.server?.off('upgrade', this.onUpgrade);
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (this.accessTimer) clearInterval(this.accessTimer);
    this.unsubscribe?.();
    this.unsubscribe = null;
    for (const [ws, c] of this.clients) {
      if (c.expiry) clearTimeout(c.expiry);
      ws.terminate();
    }
    this.clients.clear();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }

  /** Sends an update to every client subscribed to its repository. */
  broadcast(update: Update): void {
    const text = JSON.stringify({ type: 'update', update });
    for (const [ws, c] of this.clients) {
      if (c.repos.has(update.repoId) && ws.readyState === WebSocket.OPEN) ws.send(text);
    }
  }

  private onConnection(ws: WebSocket, user: AuthUser): void {
    // Subscribe to the worker's updates once there is someone to deliver to.
    this.unsubscribe ??= this.source.subscribe((u) => this.broadcast(u));
    const client: Client = { user, repos: new Set(), alive: true, expiry: null };
    if (user.exp !== null) {
      const ms = Math.min(Math.max(user.exp * 1000 - this.now(), 0), MAX_TIMER_MS);
      client.expiry = setTimeout(() => ws.close(CLOSE_TOKEN_EXPIRED, 'token expired'), ms);
    }
    this.clients.set(ws, client);
    ws.on('pong', () => {
      client.alive = true;
    });
    ws.on('message', (data) => this.onMessage(ws, client, data));
    ws.on('close', () => {
      if (client.expiry) clearTimeout(client.expiry);
      this.clients.delete(ws);
    });
    ws.on('error', () => ws.terminate());
    ws.send(JSON.stringify({ type: 'ready', role: user.role }));
  }

  private onMessage(ws: WebSocket, client: Client, data: RawData): void {
    const msg = parseClientMessage(data);
    if (!msg) {
      ws.send(JSON.stringify({ type: 'error', code: 'bad_request' }));
      return;
    }
    if (msg.type === 'unsubscribe') {
      for (const r of msg.repos) client.repos.delete(r);
      ws.send(JSON.stringify({ type: 'subscribed', repos: [...client.repos].sort() }));
      return;
    }
    // Re-read the caller's memberships before granting a subscription.
    void this.opts.authenticator.refresh(client.user).then(
      (user) => {
        client.user = user;
        this.subscribe(ws, client, msg.repos);
      },
      (err: unknown) => this.onAccessError(ws, err),
    );
  }

  private subscribe(ws: WebSocket, client: Client, repos: string[]): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    const forbidden = repos.filter((r) => !canAccessRepo(client.user, r));
    for (const r of repos) if (canAccessRepo(client.user, r)) client.repos.add(r);
    if (forbidden.length > 0) ws.send(JSON.stringify({ type: 'error', code: 'forbidden', repos: forbidden }));
    ws.send(JSON.stringify({ type: 'subscribed', repos: [...client.repos].sort() }));
  }

  /** An invalid token or deleted user closes the connection; a database error is reported and retried later. */
  private onAccessError(ws: WebSocket, err: unknown): void {
    if (err instanceof AuthError) ws.close(CLOSE_UNAUTHORIZED, 'unauthorized');
    else if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'error', code: 'unavailable' }));
  }

  /** Re-reads every connection's rights and drops repositories it may no longer read. Exposed for tests. */
  async refreshAll(): Promise<void> {
    await Promise.all(
      [...this.clients].map(async ([ws, client]) => {
        try {
          client.user = await this.opts.authenticator.refresh(client.user);
        } catch (err) {
          this.onAccessError(ws, err);
          return;
        }
        const revoked = [...client.repos].filter((r) => !canAccessRepo(client.user, r));
        if (revoked.length === 0) return;
        for (const r of revoked) client.repos.delete(r);
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'error', code: 'forbidden', repos: revoked }));
          ws.send(JSON.stringify({ type: 'subscribed', repos: [...client.repos].sort() }));
        }
      }),
    );
  }

  private ping(): void {
    for (const [ws, c] of this.clients) {
      if (!c.alive) {
        ws.terminate();
        continue;
      }
      c.alive = false;
      ws.ping();
    }
  }
}
