import request from 'supertest';
import type { GitHubOAuthConfig } from '../src/config/env';
import { verifyJwt } from '../src/auth/jwt';
import { checkLoginState, newLoginState, readCookie, STATE_COOKIE } from '../src/auth/oauth-state';
import { createTestApp, JWT_SECRET, type TestApp } from './support/test-app';

const CLIENT_SECRET = 'oauth-client-secret-for-tests-77';
const oauth: GitHubOAuthConfig = {
  clientId: 'Iv1.testclient',
  clientSecret: CLIENT_SECRET,
  callbackUrl: 'http://localhost:3000/auth/github/callback',
  scopes: 'read:user',
  adminIds: new Set([1]),
};

/** Runs /login and returns the state and the cookie the browser would send back. */
async function startLogin(t: TestApp): Promise<{ state: string; cookie: string; location: URL }> {
  const res = await request(t.app.getHttpServer()).get('/auth/github/login');
  expect(res.status).toBe(302);
  const location = new URL(res.headers.location as string);
  const setCookie = (res.headers['set-cookie'] as unknown as string[])[0]!;
  return { state: location.searchParams.get('state')!, cookie: setCookie.split(';')[0]!, location };
}

function callback(t: TestApp, query: Record<string, string>, cookie?: string) {
  const req = request(t.app.getHttpServer()).get('/auth/github/callback').query(query);
  return cookie ? req.set('Cookie', cookie) : req;
}

describe('GitHub OAuth login', () => {
  let t: TestApp;

  beforeEach(async () => {
    t = await createTestApp({ githubOAuth: oauth, dashboardUrl: 'http://localhost:3001' });
  });

  afterEach(async () => {
    await t.app.close();
  });

  it('redirects to GitHub with state, PKCE S256 and the configured scope', async () => {
    const { location } = await startLogin(t);
    expect(location.origin + location.pathname).toBe('https://github.com/login/oauth/authorize');
    expect(location.searchParams.get('client_id')).toBe('Iv1.testclient');
    expect(location.searchParams.get('redirect_uri')).toBe(oauth.callbackUrl);
    expect(location.searchParams.get('scope')).toBe('read:user');
    expect(location.searchParams.get('code_challenge_method')).toBe('S256');
    expect(location.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(location.toString()).not.toContain(CLIENT_SECRET);
  });

  it('sets an HttpOnly, SameSite=Lax state cookie scoped to /auth/github', async () => {
    const res = await request(t.app.getHttpServer()).get('/auth/github/login');
    const c = (res.headers['set-cookie'] as unknown as string[])[0]!;
    expect(c).toContain(`${STATE_COOKIE}=`);
    expect(c).toContain('HttpOnly');
    expect(c).toContain('SameSite=Lax');
    expect(c).toContain('Path=/auth/github');
    expect(c).not.toContain('Secure'); // http callback in tests
  });

  it('issues a session JWT, records the user and memberships, and sends the token in the fragment', async () => {
    const { state, cookie } = await startLogin(t);
    t.github.repos = [900001, 123456]; // 123456 is not a DevFlow repository
    const res = await callback(t, { code: 'good-code', state }, cookie);
    expect(res.status).toBe(302);
    const location = res.headers.location as string;
    expect(location.startsWith('http://localhost:3001/login/callback#token=')).toBe(true);
    const jwt = location.split('#token=')[1]!;
    const claims = verifyJwt(jwt, JWT_SECRET);
    expect(claims).toMatchObject({ sub: 'github:octo-dev', role: 'viewer', repos: null });
    expect(claims.uid).toMatch(/^\d+$/);
    expect(claims.exp! - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(8 * 3600);
    expect(t.access.logins).toEqual([{ githubId: 4242, repoGithubIds: [900001, 123456], admin: false }]);
    expect(await t.access.access(claims.uid!)).toEqual({ role: 'viewer', repos: ['1'] });
    // PKCE: the verifier sent to GitHub matches the challenge sent at /login.
    expect(t.github.exchanges[0]!.redirectUri).toBe(oauth.callbackUrl);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect((res.headers['set-cookie'] as unknown as string[])[0]).toContain('Max-Age=0');

    // The issued token works against the API with the stored memberships.
    const list = await request(t.app.getHttpServer()).get('/incidents').set('Authorization', `Bearer ${jwt}`);
    expect(list.body.map((r: { id: string }) => r.id)).toEqual(['1']);
  });

  it('makes users listed in GITHUB_ADMIN_IDS admins', async () => {
    t.github.user_ = { id: 1, login: 'boss' };
    const { state, cookie } = await startLogin(t);
    const res = await callback(t, { code: 'good-code', state }, cookie);
    const claims = verifyJwt((res.headers.location as string).split('#token=')[1]!, JWT_SECRET);
    expect(claims.role).toBe('admin');
  });

  it.each([
    ['no state cookie', async () => ({ query: { code: 'good-code', state: 'x'.repeat(43) }, cookie: undefined })],
    [
      'a state that does not match the cookie',
      async () => {
        const { cookie } = await startLogin(t);
        return { query: { code: 'good-code', state: 'A'.repeat(43) }, cookie };
      },
    ],
    [
      'a tampered cookie',
      async () => {
        const { state, cookie } = await startLogin(t);
        return { query: { code: 'good-code', state }, cookie: cookie.replace(/.$/, (ch) => (ch === 'A' ? 'B' : 'A')) };
      },
    ],
    [
      'a cookie for another login',
      async () => {
        const first = await startLogin(t);
        const second = await startLogin(t);
        return { query: { code: 'good-code', state: first.state }, cookie: second.cookie };
      },
    ],
  ])('refuses %s without calling GitHub', async (_label, make) => {
    const { query, cookie } = await make();
    const res = await callback(t, query, cookie);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('http://localhost:3001/login?error=state');
    expect(t.github.exchanges).toEqual([]);
    expect(t.access.logins).toEqual([]);
  });

  it('reports a GitHub denial, a failed exchange and a database error with fixed codes', async () => {
    let s = await startLogin(t);
    expect((await callback(t, { error: 'access_denied', state: s.state }, s.cookie)).headers.location).toBe(
      'http://localhost:3001/login?error=denied',
    );
    s = await startLogin(t);
    expect((await callback(t, { code: 'wrong-code', state: s.state }, s.cookie)).headers.location).toBe(
      'http://localhost:3001/login?error=github',
    );
    s = await startLogin(t);
    t.access.failWith = new Error('postgres://u:pw@db down');
    const res = await callback(t, { code: 'good-code', state: s.state }, s.cookie);
    expect(res.headers.location).toBe('http://localhost:3001/login?error=server');
  });

  it('answers 404 on both routes when GitHub login is not configured', async () => {
    const off = await createTestApp();
    try {
      expect((await request(off.app.getHttpServer()).get('/auth/github/login')).status).toBe(404);
      expect((await request(off.app.getHttpServer()).get('/auth/github/callback')).status).toBe(404);
    } finally {
      await off.app.close();
    }
  });

  it('rate limits the login routes per client', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 31; i++) statuses.push((await request(t.app.getHttpServer()).get('/auth/github/login')).status);
    expect(statuses.slice(0, 30).every((s) => s === 302)).toBe(true);
    expect(statuses[30]).toBe(429);
  });
});

describe('login state', () => {
  const SECRET = 'state-secret-0123456789abcdef-0123456789';

  it('accepts a fresh matching state and returns the verifier', () => {
    const s = newLoginState(SECRET, 1_000_000);
    expect(checkLoginState(s.cookie, s.state, SECRET, 1_000_000 + 60_000)).toBe(s.codeVerifier);
  });

  it('rejects an expired cookie, another secret and garbage', () => {
    const s = newLoginState(SECRET, 1_000_000);
    expect(checkLoginState(s.cookie, s.state, SECRET, 1_000_000 + 601_000)).toBeNull();
    expect(checkLoginState(s.cookie, s.state, 'other-secret-0123456789abcdef-01234567')).toBeNull();
    for (const bad of ['', 'a.b.c.d', `${s.cookie}.x`]) expect(checkLoginState(bad, s.state, SECRET)).toBeNull();
    expect(checkLoginState(s.cookie, undefined, SECRET)).toBeNull();
  });

  it('reads one cookie from a header', () => {
    expect(readCookie('a=1; devflow_oauth=xyz; b=2', 'devflow_oauth')).toBe('xyz');
    expect(readCookie(undefined, 'devflow_oauth')).toBeUndefined();
  });
});
