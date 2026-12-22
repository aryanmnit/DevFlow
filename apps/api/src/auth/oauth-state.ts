import * as crypto from 'crypto';

export const STATE_COOKIE = 'devflow_oauth';
export const STATE_COOKIE_PATH = '/auth/github';
export const STATE_TTL_SECONDS = 600;

const B64URL = /^[A-Za-z0-9_-]{43}$/;

function b64url(buf: Buffer): string {
  return buf.toString('base64url');
}

function mac(secret: string, payload: string): string {
  return b64url(crypto.createHmac('sha256', secret).update(`oauth-state:${payload}`).digest());
}

export interface LoginState {
  state: string;
  codeVerifier: string;
  codeChallenge: string;
  /** Cookie value: `<state>.<verifier>.<issuedAt>.<hmac>`. */
  cookie: string;
}

/** A fresh `state` and PKCE verifier, bound together in an HMAC-signed cookie value. */
export function newLoginState(secret: string, nowMs: number = Date.now()): LoginState {
  const state = b64url(crypto.randomBytes(32));
  const codeVerifier = b64url(crypto.randomBytes(32));
  const codeChallenge = b64url(crypto.createHash('sha256').update(codeVerifier).digest());
  const payload = `${state}.${codeVerifier}.${Math.floor(nowMs / 1000)}`;
  return { state, codeVerifier, codeChallenge, cookie: `${payload}.${mac(secret, payload)}` };
}

/**
 * Checks the cookie's signature and age and that `state` (from the query)
 * matches it. Returns the PKCE verifier, or null. Constant-time comparisons; never throws.
 */
export function checkLoginState(
  cookie: string | undefined,
  state: unknown,
  secret: string,
  nowMs: number = Date.now(),
): string | null {
  if (typeof cookie !== 'string' || typeof state !== 'string' || !B64URL.test(state)) return null;
  const parts = cookie.split('.');
  if (parts.length !== 4) return null;
  const [s, verifier, issued, sig] = parts as [string, string, string, string];
  if (!B64URL.test(s) || !B64URL.test(verifier) || !/^\d{1,12}$/.test(issued) || !B64URL.test(sig)) return null;
  if (!equal(sig, mac(secret, `${s}.${verifier}.${issued}`))) return null;
  const age = Math.floor(nowMs / 1000) - Number(issued);
  if (age < 0 || age > STATE_TTL_SECONDS) return null;
  return equal(s, state) ? verifier : null;
}

function equal(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** Reads one cookie from a Cookie header. */
export function readCookie(header: string | undefined, name: string): string | undefined {
  if (typeof header !== 'string') return undefined;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

export function stateCookie(value: string, secure: boolean): string {
  return `${STATE_COOKIE}=${value}; Path=${STATE_COOKIE_PATH}; Max-Age=${STATE_TTL_SECONDS}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}

export function clearStateCookie(secure: boolean): string {
  return `${STATE_COOKIE}=; Path=${STATE_COOKIE_PATH}; Max-Age=0; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}
