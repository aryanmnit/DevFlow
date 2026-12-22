import type { INestApplication } from '@nestjs/common';
import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { APP_CONFIG } from './config/config.module';
import type { AppConfig } from './config/env';
import { ApiMetrics } from './telemetry/metrics';
import { rateLimit } from './webhooks/rate-limit';

export const WEBHOOK_PATH = '/webhooks/github';
export const AUTH_PATH = '/auth/github';
/** Login attempts per client IP per minute (each callback makes GitHub API calls). */
export const AUTH_RATE_LIMIT = 30;

/**
 * Installs body parsers. The app must be created with `{ bodyParser: false }`.
 *
 * The webhook route gets the raw bytes (needed for HMAC verification). JSON
 * parsing is explicitly skipped for that route so it can never consume or
 * replace the raw body, regardless of body-parser internals.
 */
export function configureApp(app: INestApplication): void {
  const config = app.get<AppConfig>(APP_CONFIG);
  // First, so every response (including 429s and parser errors) is measured.
  app.use(app.get(ApiMetrics).middleware());
  // Rate limiting runs first, so a rejected request never has its body read.
  app.use(
    WEBHOOK_PATH,
    rateLimit({ limit: config.webhookRateLimit, windowMs: config.webhookRateWindowMs }),
  );
  app.use(AUTH_PATH, rateLimit({ limit: AUTH_RATE_LIMIT, windowMs: 60_000 }));
  const json = express.json({ limit: '1mb' });
  const jsonExceptWebhook: RequestHandler = (req: Request, res: Response, next: NextFunction) => {
    if (isWebhookPath(req.path)) {
      next();
      return;
    }
    json(req, res, next);
  };

  app.use(WEBHOOK_PATH, express.raw({ type: '*/*', limit: '25mb' }));
  app.use(jsonExceptWebhook);
}

function isWebhookPath(path: string): boolean {
  const normalized = path.length > 1 ? path.replace(/\/+$/, '') : path;
  return normalized.toLowerCase() === WEBHOOK_PATH;
}
