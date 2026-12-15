import * as crypto from 'crypto';

/** Prefix GitHub uses for the X-Hub-Signature-256 header value. */
export const SIGNATURE_PREFIX = 'sha256=';

/**
 * Computes the expected GitHub signature: `sha256=` + lowercase hex
 * HMAC-SHA256 of the raw body keyed with the webhook secret.
 */
export function computeSignature(rawBody: Buffer, secret: string): string {
  const digest = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  return SIGNATURE_PREFIX + digest;
}

/**
 * Verifies an X-Hub-Signature-256 header against the raw body.
 * Returns false for missing, empty, unprefixed, wrong-length, or
 * mismatched signatures. Never throws for any string input.
 */
export function verifySignature(
  rawBody: Buffer,
  header: string | undefined,
  secret: string,
): boolean {
  if (typeof header !== 'string' || header.length === 0) {
    return false;
  }
  if (!header.startsWith(SIGNATURE_PREFIX)) {
    return false;
  }

  const expected = Buffer.from(computeSignature(rawBody, secret), 'utf8');
  const received = Buffer.from(header, 'utf8');

  // timingSafeEqual throws on unequal lengths, so check first.
  if (received.length !== expected.length) {
    return false;
  }

  return crypto.timingSafeEqual(received, expected);
}
