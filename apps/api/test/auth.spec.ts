import { execFileSync } from 'child_process';
import * as path from 'path';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { AuthError, canAccessRepo, verifyJwt } from '../src/auth/jwt';
import { computeSignature } from '../src/webhooks/signature';
import { createTestApp, JWT_SECRET, token, type TestApp } from './support/test-app';

describe('verifyJwt', () => {
  it('returns the claims of a valid HS256 token', () => {
    const user = verifyJwt(token({ role: 'admin', sub: 'alice', repos: ['1', '2'] }), JWT_SECRET);
    expect(user).toMatchObject({ sub: 'alice', role: 'admin', repos: ['1', '2'] });
    expect(typeof user.exp).toBe('number');
  });

  it('treats a token without a repos claim as access to every repository', () => {
    const user = verifyJwt(token(), JWT_SECRET);
    expect(user.repos).toBeNull();
    expect(canAccessRepo(user, '42')).toBe(true);
    expect(canAccessRepo({ repos: ['1'] }, '42')).toBe(false);
  });

  it.each([
    ['a wrong signature', () => token({ secret: 'another-secret-0123456789abcdef-012345' })],
    ['an expired token', () => token({ expiresIn: -10 })],
    ['a token without exp', () => token({ noExp: true })],
    ['an unknown role', () => token({ role: 'root' })],
    ['a malformed repos claim', () => jwt.sign({ sub: 'x', role: 'viewer', repos: ['abc'], exp: 9e9 }, JWT_SECRET)],
    ['alg none', () => jwt.sign({ sub: 'x', role: 'admin', exp: 9e9 }, '', { algorithm: 'none' })],
    ['HS512 instead of HS256', () => jwt.sign({ sub: 'x', role: 'admin', exp: 9e9 }, JWT_SECRET, { algorithm: 'HS512' })],
    ['garbage', () => 'not.a.jwt'],
  ])('rejects %s with a fixed message', (_label, make) => {
    const t = make();
    expect(() => verifyJwt(t, JWT_SECRET)).toThrow(AuthError);
    try {
      verifyJwt(t, JWT_SECRET);
    } catch (err) {
      expect((err as Error).message).not.toContain(t);
    }
  });
});

describe('scripts/mint-dev-jwt.mjs', () => {
  const script = path.resolve(__dirname, '..', '..', '..', 'scripts', 'mint-dev-jwt.mjs');
  const run = (args: string[], env: Record<string, string>) =>
    execFileSync(process.execPath, [script, ...args], { env: { PATH: process.env.PATH ?? '', ...env }, encoding: 'utf8' }).trim();

  it('mints a token the API accepts', () => {
    const t = run(['--role', 'admin', '--sub', 'me', '--ttl', '1h', '--repos', '1,2'], { JWT_SECRET });
    expect(verifyJwt(t, JWT_SECRET)).toMatchObject({ sub: 'me', role: 'admin', repos: ['1', '2'] });
    expect(t).not.toContain(JWT_SECRET);
  });

  it('refuses to run without a long enough JWT_SECRET', () => {
    expect(() => run([], { JWT_SECRET: 'short' })).toThrow();
  });
});

describe('JWT guard and role check', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp();
  });

  afterAll(async () => {
    await t.app.close();
  });

  const get = (path: string, auth?: string) => {
    const req = request(t.app.getHttpServer()).get(path);
    return auth === undefined ? req : req.set('Authorization', auth);
  };

  it.each(['/incidents', '/incidents/1', '/deployments', '/metrics', '/analytics', '/dlq', '/services', '/me'])(
    'GET %s returns 401 without a token',
    async (path) => {
      const res = await get(path);
      expect(res.status).toBe(401);
    },
  );

  it.each([
    ['a non-Bearer scheme', `Basic ${token()}`],
    ['an expired token', `Bearer ${token({ expiresIn: -5 })}`],
    ['a token signed with another secret', `Bearer ${token({ secret: 'x'.repeat(40) })}`],
  ])('returns 401 for %s', async (_label, auth) => {
    const res = await get('/incidents', auth);
    expect(res.status).toBe(401);
    expect(res.text).not.toContain(auth.split(' ')[1]);
  });

  it('rejects an opaque (non-JWT) bearer token such as the retired DLQ admin token', async () => {
    const res = await get('/incidents', `Bearer ${'a'.repeat(64)}`);
    expect(res.status).toBe(401);
  });

  it('lets a viewer read', async () => {
    const res = await get('/incidents', `Bearer ${token()}`);
    expect(res.status).toBe(200);
    expect(res.body.map((r: { id: string }) => r.id)).toEqual(['1', '2']);
  });

  it('limits a token with a repos claim to those repositories', async () => {
    const auth = `Bearer ${token({ repos: ['1'] })}`;
    const list = await get('/incidents', auth);
    expect(list.body.map((r: { id: string }) => r.id)).toEqual(['1']);
    expect((await get('/incidents/2', auth)).status).toBe(404);
    expect((await get('/incidents?repo=2', auth)).body).toEqual([]);
  });

  it('keeps the health check public', async () => {
    const res = await get('/health');
    expect(res.status).toBe(200);
  });

  it('keeps the webhook public (signature checked, no JWT)', async () => {
    const body = JSON.stringify({ zen: 'hi' });
    const res = await request(t.app.getHttpServer())
      .post('/webhooks/github')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', computeSignature(Buffer.from(body), 'test-webhook-secret'))
      .set('X-GitHub-Delivery', 'auth-spec-1')
      .set('X-GitHub-Event', 'ping')
      .send(body);
    expect(res.status).toBe(202);
  });

  it('returns 403 when a viewer asks for a summary', async () => {
    const res = await request(t.app.getHttpServer())
      .post('/incidents/1/summarize')
      .set('Authorization', `Bearer ${token({ role: 'viewer' })}`);
    expect(res.status).toBe(403);
    expect(t.enqueuer.summaryRequests).toEqual([]);
  });

  it('queues a summary for an admin', async () => {
    const res = await request(t.app.getHttpServer())
      .post('/incidents/1/summarize')
      .set('Authorization', `Bearer ${token({ role: 'admin' })}`);
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ status: 'queued', incidentId: '1' });
    expect(t.enqueuer.summaryRequests).toEqual(['1']);
  });

  it('returns 404 when an admin summarizes an incident outside their repositories', async () => {
    const res = await request(t.app.getHttpServer())
      .post('/incidents/2/summarize')
      .set('Authorization', `Bearer ${token({ role: 'admin', repos: ['1'] })}`);
    expect(res.status).toBe(404);
  });

  it('returns 403 when a viewer replays a dead letter', async () => {
    const res = await request(t.app.getHttpServer())
      .post('/dlq/1/replay')
      .set('Authorization', `Bearer ${token({ role: 'viewer' })}`);
    expect(res.status).toBe(403);
    expect(t.enqueuer.replaceCalls).toEqual([]);
  });

  it('lets an admin JWT reach the replay handler', async () => {
    const res = await request(t.app.getHttpServer())
      .post('/dlq/999/replay')
      .set('Authorization', `Bearer ${token({ role: 'admin' })}`);
    // Past the guards: the fake store has no dead letter 999.
    expect(res.status).toBe(404);
  });

  it('no longer accepts a static admin token on replay', async () => {
    const res = await request(t.app.getHttpServer())
      .post('/dlq/999/replay')
      .set('Authorization', `Bearer ${'a'.repeat(64)}`);
    expect(res.status).toBe(401);
  });

  it('returns 400 for invalid query parameters', async () => {
    const auth = `Bearer ${token()}`;
    expect((await get('/incidents?status=closed', auth)).status).toBe(400);
    expect((await get('/deployments?from=yesterday', auth)).status).toBe(400);
    expect((await get('/deployments?repo=1;DROP', auth)).status).toBe(400);
    expect((await get('/analytics?from=2025-02-01&to=2025-01-01', auth)).status).toBe(400);
  });
});

describe('webhook rate limit', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp({ webhookRateLimit: 2, webhookRateWindowMs: 60_000 });
  });

  afterAll(async () => {
    await t.app.close();
  });

  it('returns 429 with Retry-After once the limit is exceeded', async () => {
    const post = () => request(t.app.getHttpServer()).post('/webhooks/github').send('{}');
    expect((await post()).status).toBe(401); // unsigned, but counted
    expect((await post()).status).toBe(401);
    const res = await post();
    expect(res.status).toBe(429);
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('does not rate-limit other routes', async () => {
    const res = await request(t.app.getHttpServer()).get('/health');
    expect(res.status).toBe(200);
  });
});
