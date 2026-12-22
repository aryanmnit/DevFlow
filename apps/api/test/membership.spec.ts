import request from 'supertest';
import { createTestApp, token, type TestApp } from './support/test-app';

/**
 * GitHub login sessions (JWT with a uid claim): role and repositories come
 * from the users and memberships tables on every request, not from the token.
 */
describe('membership checks for login sessions', () => {
  let t: TestApp;

  beforeEach(async () => {
    t = await createTestApp();
  });

  afterEach(async () => {
    await t.app.close();
  });

  const get = (path: string, jwt: string) =>
    request(t.app.getHttpServer()).get(path).set('Authorization', `Bearer ${jwt}`);
  const post = (path: string, jwt: string) =>
    request(t.app.getHttpServer()).post(path).set('Authorization', `Bearer ${jwt}`);

  it('uses the memberships table, ignoring role and repos claims in the token', async () => {
    t.access.setUser('7', 'viewer', ['1']);
    // A forged-looking claim set: admin with every repository. Only uid is trusted.
    const jwt = token({ uid: '7', role: 'admin' });
    expect((await get('/incidents', jwt)).body.map((r: { id: string }) => r.id)).toEqual(['1']);
    expect((await get('/incidents/2', jwt)).status).toBe(404);
    expect((await get('/me', jwt)).body).toMatchObject({ role: 'viewer', repos: ['1'] });
    expect((await post('/incidents/1/summarize', jwt)).status).toBe(403);
  });

  it('applies a removed membership on the next request', async () => {
    t.access.setUser('7', 'viewer', ['1', '2']);
    const jwt = token({ uid: '7' });
    expect((await get('/incidents', jwt)).body).toHaveLength(2);
    t.access.setUser('7', 'viewer', ['2']);
    expect((await get('/incidents', jwt)).body.map((r: { id: string }) => r.id)).toEqual(['2']);
    expect((await get('/incidents/1', jwt)).status).toBe(404);
    t.access.setUser('7', 'viewer', []);
    expect((await get('/incidents', jwt)).body).toEqual([]);
    expect((await get('/services', jwt)).body).toEqual([]);
  });

  it.each(['/services', '/incidents', '/deployments', '/metrics', '/analytics', '/dlq'])(
    'passes the membership list to the store for GET %s',
    async (path) => {
      t.access.setUser('7', 'viewer', ['2']);
      t.reads.calls.length = 0;
      expect((await get(path, token({ uid: '7' }))).status).toBe(200);
      expect(t.reads.calls.length).toBeGreaterThan(0);
      for (const call of t.reads.calls) expect(call.repos).toEqual(['2']);
    },
  );

  it('answers 401 once the user is deleted', async () => {
    t.access.setUser('7', 'viewer', ['1']);
    const jwt = token({ uid: '7' });
    expect((await get('/incidents', jwt)).status).toBe(200);
    t.access.users.delete('7');
    expect((await get('/incidents', jwt)).status).toBe(401);
  });

  it('applies a demotion on the next request', async () => {
    t.access.setUser('7', 'admin', ['1']);
    const jwt = token({ uid: '7', role: 'admin' });
    expect((await post('/incidents/1/summarize', jwt)).status).toBe(202);
    t.access.setUser('7', 'viewer', ['1']);
    expect((await post('/incidents/1/summarize', jwt)).status).toBe(403);
  });

  it('answers 503 with a fixed message when the database is down', async () => {
    t.access.failWith = Object.assign(new Error('connect ECONNREFUSED postgres://u:pw@db'), { code: 'ECONNREFUSED' });
    const res = await get('/incidents', token({ uid: '7' }));
    expect(res.status).toBe(503);
    expect(res.text).not.toContain('pw@db');
  });

  it('rejects a malformed uid claim', async () => {
    expect((await get('/incidents', token({ uid: 'abc' }))).status).toBe(401);
  });

  describe('dead-letter replay is limited to member repositories', () => {
    beforeEach(() => {
      t.deadLetters.add({ id: '1', eventId: '10', deliveryId: 'd-1', repoId: '1' });
      t.deadLetters.add({ id: '2', eventId: '20', deliveryId: 'd-2', repoId: '2' });
      t.deadLetters.add({ id: '3', eventId: '30', deliveryId: 'd-3', repoId: null });
    });

    it('replays a dead letter in a member repository', async () => {
      t.access.setUser('7', 'admin', ['1']);
      const res = await post('/dlq/1/replay', token({ uid: '7', role: 'admin' }));
      expect(res.status).toBe(202);
      expect(t.enqueuer.replaceCalls).toEqual(['d-1']);
    });

    it('answers 404 and changes nothing for another repository or an unknown one', async () => {
      t.access.setUser('7', 'admin', ['1']);
      const jwt = token({ uid: '7', role: 'admin' });
      expect((await post('/dlq/2/replay', jwt)).status).toBe(404);
      expect((await post('/dlq/3/replay', jwt)).status).toBe(404);
      expect(t.deadLetters.get('2')?.replayedAt).toBeNull();
      expect(t.enqueuer.replaceCalls).toEqual([]);
    });

    it('lets an admin dev token without a repos claim replay any of them', async () => {
      expect((await post('/dlq/3/replay', token({ role: 'admin' }))).status).toBe(202);
    });

    it('limits an admin dev token with a repos claim', async () => {
      expect((await post('/dlq/2/replay', token({ role: 'admin', repos: ['1'] }))).status).toBe(404);
    });
  });
});

describe('AUTH_DEV_TOKENS=false', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp({ devTokens: false });
  });

  afterAll(async () => {
    await t.app.close();
  });

  it('rejects dev tokens and still accepts login sessions', async () => {
    t.access.setUser('7', 'viewer', ['1']);
    const get = (jwt: string) => request(t.app.getHttpServer()).get('/incidents').set('Authorization', `Bearer ${jwt}`);
    expect((await get(token({ role: 'admin' }))).status).toBe(401);
    expect((await get(token({ uid: '7' }))).status).toBe(200);
  });
});
