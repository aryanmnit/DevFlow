import * as crypto from 'crypto';

/** Scheme prefix required on the Authorization header. */
export const BEARER_PREFIX = 'Bearer ';

/**
 * Checks an `Authorization` header against the configured admin token.
 * Returns true only when the header is exactly `Bearer <token>`.
 * The comparison is constant-time; `timingSafeEqual` is only called for
 * equal-length buffers because it throws otherwise. Never throws.
 */
export function verifyAdminToken(header: string | undefined, token: string): boolean {
  if (typeof header !== 'string' || !header.startsWith(BEARER_PREFIX)) return false;
  const supplied = Buffer.from(header.slice(BEARER_PREFIX.length), 'utf8');
  const expected = Buffer.from(token, 'utf8');
  if (supplied.length !== expected.length) return false;
  return crypto.timingSafeEqual(supplied, expected);
}
