import {
  BadRequestException,
  Controller,
  Headers,
  HttpStatus,
  Inject,
  Logger,
  Post,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { Public } from '../auth/decorators';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/env';
import { isValidDeliveryId } from './delivery-id';
import { verifySignature } from './signature';
import { IngestResult, WebhooksService } from './webhooks.service';

const MAX_LOGGED_HEADER_LENGTH = 128;

/**
 * Makes a client-supplied header value safe to put in a log line: strips
 * control characters (prevents forged log lines) and caps the length.
 */
function forLog(value: string | undefined): string {
  if (typeof value !== 'string' || value.length === 0) return '-';
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\x00-\x1f\x7f]/g, '?').slice(0, MAX_LOGGED_HEADER_LENGTH);
}

/** Public: authenticated by the HMAC signature, and rate limited in configureApp. */
@Public()
@Controller('webhooks')
export class WebhooksController {
  private readonly logger = new Logger(WebhooksController.name);

  constructor(
    private readonly service: WebhooksService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  @Post('github')
  async receive(
    @Req() req: Request,
    @Headers('x-hub-signature-256') signature: string | undefined,
    @Headers('x-github-delivery') deliveryId: string | undefined,
    @Headers('x-github-event') eventType: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<IngestResult> {
    // express.raw yields a Buffer; anything else (no body, or no raw parser) is
    // treated as empty so it still goes through signature verification.
    const body: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);

    if (!verifySignature(body, signature, this.config.webhookSecret)) {
      this.reject('invalid_signature', HttpStatus.UNAUTHORIZED, deliveryId, eventType);
      throw new UnauthorizedException('Invalid signature');
    }

    if (typeof deliveryId !== 'string' || deliveryId.length === 0) {
      this.reject('missing_delivery_header', HttpStatus.BAD_REQUEST, deliveryId, eventType);
      throw new BadRequestException('Missing X-GitHub-Delivery header');
    }

    if (typeof eventType !== 'string' || eventType.length === 0) {
      this.reject('missing_event_header', HttpStatus.BAD_REQUEST, deliveryId, eventType);
      throw new BadRequestException('Missing X-GitHub-Event header');
    }
    // Runs before any storage, so invalid IDs store nothing (Req 2.7-2.9).
    if (!isValidDeliveryId(deliveryId)) {
      this.reject('invalid_delivery_id', HttpStatus.BAD_REQUEST, deliveryId, eventType);
      throw new BadRequestException('Invalid X-GitHub-Delivery header');
    }

    let payload: unknown;
    try {
      payload = JSON.parse(body.toString('utf8'));
    } catch {
      this.reject('invalid_json', HttpStatus.BAD_REQUEST, deliveryId, eventType);
      throw new BadRequestException('Invalid JSON body');
    }

    const result = await this.service.ingest(deliveryId, eventType, payload);
    const status = result.status === 'accepted' ? HttpStatus.ACCEPTED : HttpStatus.OK;
    res.status(status);
    this.logger.log(
      `outcome=${result.status} delivery=${forLog(deliveryId)} event=${forLog(eventType)} status=${status}`,
    );
    return result;
  }

  /** Logs a rejected request. Never includes headers other than delivery/event, the body, the secret, or the signature. */
  private reject(
    outcome: string,
    status: HttpStatus,
    deliveryId: string | undefined,
    eventType: string | undefined,
  ): void {
    this.logger.warn(
      `outcome=${outcome} delivery=${forLog(deliveryId)} event=${forLog(eventType)} status=${status}`,
    );
  }
}
