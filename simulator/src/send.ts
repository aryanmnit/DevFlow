import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { DATA_DIR } from './config';
import type { SimEvent } from './github-events';

/** Same rules as apps/api isValidDeliveryId (checked by the simulator tests). */
export function isValidDeliveryId(id: string): boolean {
  return /^[A-Za-z0-9_-]{1,128}$/.test(id) && !/^\d+$/.test(id);
}

/** GitHub's X-Hub-Signature-256: `sha256=` + hex HMAC-SHA256 of the raw body. */
export function sign(body: Buffer, secret: string): string {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
}

export interface SignedRequest {
  body: Buffer;
  headers: Record<string, string>;
}

export function buildRequest(event: SimEvent, secret: string): SignedRequest {
  if (!isValidDeliveryId(event.delivery_id)) {
    throw new Error(`invalid delivery id: ${event.delivery_id}`);
  }
  const body = Buffer.from(JSON.stringify(event.payload), 'utf8');
  return {
    body,
    headers: {
      'content-type': 'application/json',
      'user-agent': 'GitHub-Hookshot/devflow-simulator',
      'x-github-event': event.event,
      'x-github-delivery': event.delivery_id,
      'x-hub-signature-256': sign(body, secret),
    },
  };
}

export type SendOutcome = 'accepted' | 'duplicate';

export interface SendOptions {
  url: string;
  secret: string;
  maxAttempts?: number;
  baseDelayMs?: number;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const MAX_BACKOFF_MS = 60_000;

/** Retry-After as delay-seconds or an HTTP date, in ms; null if absent or invalid. */
export function retryAfterMs(header: string | null, now = Date.now()): number | null {
  if (header === null || header.trim() === '') return null;
  const v = header.trim();
  if (/^\d+$/.test(v)) return Math.min(Number(v) * 1000, MAX_BACKOFF_MS * 10);
  const at = Date.parse(v);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}

/**
 * Posts one delivery. 202 = accepted, 200 = duplicate (already stored); both
 * are success. 429 waits for Retry-After (else exponential backoff, capped)
 * and resends the same delivery until it gets through. 5xx and network
 * errors are retried with exponential backoff up to maxAttempts. Any other
 * status fails immediately.
 */
export async function sendEvent(event: SimEvent, opts: SendOptions): Promise<SendOutcome> {
  const { body, headers } = buildRequest(event, opts.secret);
  const doFetch = opts.fetchImpl ?? fetch;
  const maxAttempts = opts.maxAttempts ?? 5;
  const baseDelay = opts.baseDelayMs ?? 250;
  const doSleep = opts.sleepImpl ?? sleep;
  let rateLimited = 0;
  for (let attempt = 1; ; attempt++) {
    let status: number | null = null;
    let retryAfter: string | null = null;
    try {
      const res = await doFetch(opts.url, { method: 'POST', headers, body: new Uint8Array(body) });
      status = res.status;
      retryAfter = res.headers.get('retry-after');
      await res.arrayBuffer().catch(() => undefined);
    } catch {
      status = null;
    }
    if (status === 202) return 'accepted';
    if (status === 200) return 'duplicate';
    if (status === 429) {
      // Rate limited: wait and resend the same delivery. Does not use up
      // attempts, so a rate limit never causes a delivery to be skipped.
      rateLimited++;
      const wait = retryAfterMs(retryAfter) ?? Math.min(baseDelay * 2 ** (rateLimited - 1), MAX_BACKOFF_MS);
      await doSleep(wait);
      attempt--;
      continue;
    }
    const retryable = status === null || status === 429 || status >= 500;
    if (!retryable || attempt >= maxAttempts) {
      throw new Error(`delivery ${event.delivery_id} (${event.event}) failed: ${status ?? 'network error'}`);
    }
    await sleep(baseDelay * 2 ** (attempt - 1));
  }
}

export async function sendAll(
  events: SimEvent[],
  opts: SendOptions,
): Promise<{ accepted: number; duplicate: number }> {
  const counts = { accepted: 0, duplicate: 0 };
  for (const e of events) {
    counts[await sendEvent(e, opts)] += 1;
  }
  return counts;
}

if (require.main === module) {
  const secret = process.env.GITHUB_WEBHOOK_SECRET;
  if (!secret) {
    console.error('GITHUB_WEBHOOK_SECRET is required');
    process.exit(1);
  }
  const url = process.env.WEBHOOK_URL ?? `http://localhost:${process.env.PORT ?? '3000'}/webhooks/github`;
  const file = process.argv[2] ?? path.join(DATA_DIR, 'events.json');
  const events = JSON.parse(fs.readFileSync(file, 'utf8')) as SimEvent[];
  sendAll(events, { url, secret })
    .then((c) => console.log(`sent ${events.length} events: ${c.accepted} accepted (202), ${c.duplicate} duplicate (200)`))
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : 'send failed');
      process.exit(1);
    });
}
