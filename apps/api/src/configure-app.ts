import type { INestApplication } from '@nestjs/common';
import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';

export const WEBHOOK_PATH = '/webhooks/github';

/**
 * Installs body parsers. The app must be created with `{ bodyParser: false }`.
 *
 * The webhook route gets the raw bytes (needed for HMAC verification). JSON
 * parsing is explicitly skipped for that route so it can never consume or
 * replace the raw body, regardless of body-parser internals.
 */
export function configureApp(app: INestApplication): void {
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
