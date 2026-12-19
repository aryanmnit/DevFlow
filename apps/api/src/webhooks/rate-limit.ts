import type { NextFunction, Request, RequestHandler, Response } from 'express';

export interface RateLimitOptions {
  /** Requests allowed per window per client. */
  limit: number;
  windowMs: number;
  now?: () => number;
  /** Upper bound on tracked clients; expired entries are pruned when it is reached. */
  maxClients?: number;
}

/**
 * Fixed-window, in-memory rate limiter keyed by client IP. Answers 429 with
 * Retry-After before the body is read. Per process: with several API
 * replicas each one enforces its own limit.
 */
export function rateLimit(opts: RateLimitOptions): RequestHandler {
  const now = opts.now ?? Date.now;
  const maxClients = opts.maxClients ?? 10_000;
  const windows = new Map<string, { count: number; resetAt: number }>();

  return (req: Request, res: Response, next: NextFunction) => {
    const t = now();
    const key = req.ip ?? req.socket.remoteAddress ?? 'unknown';
    let w = windows.get(key);
    if (!w || w.resetAt <= t) {
      if (!w && windows.size >= maxClients) {
        for (const [k, v] of windows) if (v.resetAt <= t) windows.delete(k);
        // Still full: every slot is live, so share one bucket rather than grow without bound.
        if (windows.size >= maxClients) windows.clear();
      }
      w = { count: 0, resetAt: t + opts.windowMs };
      windows.set(key, w);
    }
    w.count++;
    if (w.count > opts.limit) {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil((w.resetAt - t) / 1000))));
      res.status(429).json({ statusCode: 429, message: 'Too Many Requests' });
      return;
    }
    next();
  };
}
