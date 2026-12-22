import * as http from 'http';
import type { AddressInfo } from 'net';
import { WebSocket } from 'ws';
import { Authenticator } from '../src/auth/authenticator';
import { CLOSE_TOKEN_EXPIRED, CLOSE_UNAUTHORIZED, JWT_PROTOCOL, StreamServer } from '../src/stream/stream-server';
import { parseUpdate, type Update } from '../src/stream/updates';
import { FakeAccessStore } from './fakes/fake-access-store';
import { FakeUpdateSource } from './fakes/fake-update-source';
import { JWT_SECRET, token } from './support/test-app';

const ORIGIN = 'http://localhost:3001';

/** Resolves with the HTTP status of a refused upgrade, or 101 if it opened. */
function upgradeStatus(url: string, protocols?: string[], headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, protocols, { headers });
    ws.once('open', () => {
      ws.terminate();
      resolve(101);
    });
    ws.once('unexpected-response', (_req, res) => {
      resolve(res.statusCode ?? 0);
      res.resume();
      ws.terminate();
    });
    ws.once('error', (err) => {
      if (!/Unexpected server response/.test(err.message)) reject(err);
    });
  });
}

/** Opens a connection and collects every JSON message it receives. */
async function connect(url: string, jwt: string): Promise<{ ws: WebSocket; messages: unknown[]; next: () => Promise<unknown> }> {
  const ws = new WebSocket(url, [JWT_PROTOCOL, jwt]);
  const messages: unknown[] = [];
  const waiters: ((m: unknown) => void)[] = [];
  ws.on('message', (data) => {
    const m = JSON.parse(data.toString());
    const w = waiters.shift();
    if (w) w(m);
    else messages.push(m);
  });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  const next = () =>
    messages.length > 0 ? Promise.resolve(messages.shift()) : new Promise<unknown>((resolve) => waiters.push(resolve));
  return { ws, messages, next };
}

const update = (repoId: string, incidentId = '7'): Update => ({
  type: 'incident',
  repoId,
  incidentId,
  at: '2025-01-06T00:00:00.000Z',
});

describe('WebSocket /stream', () => {
  let server: http.Server;
  let stream: StreamServer;
  let source: FakeUpdateSource;
  let access: FakeAccessStore;
  let url: string;
  const sockets: WebSocket[] = [];

  beforeAll(async () => {
    server = http.createServer((_req, res) => res.writeHead(404).end());
    source = new FakeUpdateSource();
    access = new FakeAccessStore();
    const authenticator = new Authenticator(access, { jwtSecret: JWT_SECRET, devTokens: true });
    // accessRefreshMs is long: the tests call refreshAll() directly.
    stream = new StreamServer(source, { authenticator, origins: [ORIGIN], heartbeatMs: 60_000, accessRefreshMs: 3_600_000 });
    stream.attach(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/stream`;
  });

  afterEach(() => {
    for (const ws of sockets.splice(0)) ws.terminate();
    access.users.clear();
    access.failWith = null;
  });

  afterAll(async () => {
    await stream.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  describe('auth on connect', () => {
    it('refuses a connection without a token (401)', async () => {
      expect(await upgradeStatus(url)).toBe(401);
    });

    it('refuses an invalid token (401)', async () => {
      expect(await upgradeStatus(url, [JWT_PROTOCOL, 'not.a.jwt'])).toBe(401);
    });

    it('refuses a token signed with another secret (401)', async () => {
      expect(await upgradeStatus(url, [JWT_PROTOCOL, token({ secret: 'y'.repeat(40) })])).toBe(401);
    });

    it('refuses an expired token (401)', async () => {
      expect(await upgradeStatus(url, [JWT_PROTOCOL, token({ expiresIn: -1 })])).toBe(401);
    });

    it('refuses a browser origin that is not allowed (403)', async () => {
      expect(await upgradeStatus(url, [JWT_PROTOCOL, token()], { Origin: 'https://evil.example' })).toBe(403);
    });

    it('refuses other paths (404)', async () => {
      expect(await upgradeStatus(url.replace('/stream', '/other'), [JWT_PROTOCOL, token()])).toBe(404);
    });

    it('opens with a valid token as a subprotocol or a Bearer header', async () => {
      expect(await upgradeStatus(url, [JWT_PROTOCOL, token()], { Origin: ORIGIN })).toBe(101);
      expect(await upgradeStatus(url, undefined, { Authorization: `Bearer ${token()}` })).toBe(101);
    });
  });

  describe('login sessions (memberships from the database)', () => {
    it('refuses the upgrade for a deleted user (401) and answers 503 when the database is down', async () => {
      expect(await upgradeStatus(url, [JWT_PROTOCOL, token({ uid: '9' })])).toBe(401);
      access.failWith = Object.assign(new Error('down'), { code: 'ECONNREFUSED' });
      expect(await upgradeStatus(url, [JWT_PROTOCOL, token({ uid: '9' })])).toBe(503);
    });

    it('checks memberships on every subscribe message, ignoring repos claims', async () => {
      access.setUser('9', 'viewer', ['1']);
      const c = await connect(url, token({ uid: '9' }));
      sockets.push(c.ws);
      await c.next(); // ready
      c.ws.send(JSON.stringify({ type: 'subscribe', repos: ['1', '2'] }));
      expect(await c.next()).toEqual({ type: 'error', code: 'forbidden', repos: ['2'] });
      expect(await c.next()).toEqual({ type: 'subscribed', repos: ['1'] });
      // Membership granted later: the next subscribe sees it.
      access.setUser('9', 'viewer', ['1', '2']);
      c.ws.send(JSON.stringify({ type: 'subscribe', repos: ['2'] }));
      expect(await c.next()).toEqual({ type: 'subscribed', repos: ['1', '2'] });
    });

    it('drops a revoked repository from an open connection', async () => {
      access.setUser('9', 'viewer', ['1', '2']);
      const c = await connect(url, token({ uid: '9' }));
      sockets.push(c.ws);
      await c.next();
      c.ws.send(JSON.stringify({ type: 'subscribe', repos: ['1', '2'] }));
      expect(await c.next()).toEqual({ type: 'subscribed', repos: ['1', '2'] });
      access.setUser('9', 'viewer', ['2']);
      await stream.refreshAll();
      expect(await c.next()).toEqual({ type: 'error', code: 'forbidden', repos: ['1'] });
      expect(await c.next()).toEqual({ type: 'subscribed', repos: ['2'] });
      source.push(update('1', '5'));
      source.push(update('2', '6'));
      expect(await c.next()).toMatchObject({ type: 'update', update: { repoId: '2', incidentId: '6' } });
    });

    it('closes the connection when the user is deleted', async () => {
      access.setUser('9', 'viewer', ['1']);
      const c = await connect(url, token({ uid: '9' }));
      sockets.push(c.ws);
      await c.next();
      const closed = new Promise<number>((resolve) => c.ws.once('close', (n) => resolve(n)));
      access.users.delete('9');
      await stream.refreshAll();
      expect(await closed).toBe(CLOSE_UNAUTHORIZED);
    });
  });
  describe('per-repository subscriptions', () => {
    it('delivers updates only for subscribed repositories', async () => {
      const c = await connect(url, token());
      sockets.push(c.ws);
      expect(await c.next()).toEqual({ type: 'ready', role: 'viewer' });
      c.ws.send(JSON.stringify({ type: 'subscribe', repos: ['1'] }));
      expect(await c.next()).toEqual({ type: 'subscribed', repos: ['1'] });
      source.push(update('2', '99'));
      source.push(update('1', '7'));
      expect(await c.next()).toEqual({ type: 'update', update: update('1', '7') });
      expect(c.messages).toEqual([]);
    });

    it('refuses repositories outside the token repos claim', async () => {
      const c = await connect(url, token({ repos: ['1'] }));
      sockets.push(c.ws);
      await c.next(); // ready
      c.ws.send(JSON.stringify({ type: 'subscribe', repos: ['1', '2'] }));
      expect(await c.next()).toEqual({ type: 'error', code: 'forbidden', repos: ['2'] });
      expect(await c.next()).toEqual({ type: 'subscribed', repos: ['1'] });
      source.push(update('2'));
      source.push(update('1'));
      expect(await c.next()).toMatchObject({ type: 'update', update: { repoId: '1' } });
    });

    it('answers malformed messages with bad_request', async () => {
      const c = await connect(url, token());
      sockets.push(c.ws);
      await c.next();
      c.ws.send(JSON.stringify({ type: 'subscribe', repos: ['../1'] }));
      expect(await c.next()).toEqual({ type: 'error', code: 'bad_request' });
    });

    it('closes the connection when the token expires', async () => {
      const c = await connect(url, token({ expiresIn: 1 }));
      sockets.push(c.ws);
      const code = await new Promise<number>((resolve) => c.ws.once('close', (n) => resolve(n)));
      expect(code).toBe(CLOSE_TOKEN_EXPIRED);
    });
  });
});

describe('parseUpdate', () => {
  it('accepts a well-formed update', () => {
    expect(parseUpdate(JSON.stringify(update('3', '4')))).toEqual(update('3', '4'));
  });

  it('accepts an event update with its delivery id', () => {
    const e = { type: 'event', repoId: '1', eventId: '9', deliveryId: 'a1b2-c3', at: '2025-01-06T00:00:00.000Z' };
    expect(parseUpdate(JSON.stringify(e))).toEqual(e);
    expect(parseUpdate(JSON.stringify({ ...e, deliveryId: 'a:b' }))).toBeNull();
    expect(parseUpdate(JSON.stringify({ ...e, eventId: undefined }))).toBeNull();
  });

  it.each(['not json', '{}', JSON.stringify({ type: 'drop', repoId: '1', incidentId: '1' }), JSON.stringify({ type: 'incident', repoId: 1, incidentId: '1' })])(
    'drops %p',
    (raw) => {
      expect(parseUpdate(raw)).toBeNull();
    },
  );
});
