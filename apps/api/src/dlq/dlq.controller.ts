import {
  BadRequestException,
  Controller,
  HttpCode,
  HttpException,
  HttpStatus,
  Logger,
  Param,
  Post,
} from '@nestjs/common';
import { AllowDlqToken, Roles } from '../auth/decorators';
import { DlqService, type ReplayResult } from './dlq.service';

/** Positive integer that fits in a Postgres BIGINT (max 19 digits). */
const DEAD_LETTER_ID_PATTERN = /^[1-9][0-9]{0,18}$/;

/**
 * Dead-letter admin endpoints. Needs an admin JWT, or the DLQ admin token until it
 * is retired. The global guards run before the handler, so an unauthenticated
 * request gets 401 before `id` is parsed (Req 7.2).
 * Logs record outcome, dead-letter id, and status only; the Authorization
 * header and token are never logged (Req 7.14).
 */
@Controller('dlq')
@Roles('admin')
@AllowDlqToken()
export class DlqController {
  private readonly logger = new Logger(DlqController.name);

  constructor(private readonly service: DlqService) {}

  @Post(':id/replay')
  @HttpCode(HttpStatus.ACCEPTED)
  async replay(@Param('id') raw: string): Promise<ReplayResult> {
    if (typeof raw !== 'string' || !DEAD_LETTER_ID_PATTERN.test(raw)) {
      // The raw value is client-supplied and not logged.
      this.logger.warn(`outcome=invalid_id dead_letter=- status=${HttpStatus.BAD_REQUEST}`);
      throw new BadRequestException('Invalid dead letter id');
    }

    try {
      const result = await this.service.replay(raw);
      this.logger.log(`outcome=replayed dead_letter=${raw} status=${HttpStatus.ACCEPTED}`);
      return result;
    } catch (err) {
      const status =
        err instanceof HttpException ? err.getStatus() : HttpStatus.INTERNAL_SERVER_ERROR;
      this.logger.warn(`outcome=${outcomeFor(status)} dead_letter=${raw} status=${status}`);
      throw err;
    }
  }
}

function outcomeFor(status: number): string {
  switch (status) {
    case HttpStatus.NOT_FOUND:
      return 'not_found';
    case HttpStatus.CONFLICT:
      return 'conflict';
    case HttpStatus.SERVICE_UNAVAILABLE:
      return 'unavailable';
    default:
      return 'error';
  }
}
