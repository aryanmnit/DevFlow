import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Enqueuer, type ReplaceResult } from '../queue/enqueuer';
import { Clock } from '../webhooks/clock';
import { isConnectionError } from '../webhooks/webhooks.service';
import { type ClaimResult, DeadLetterStore } from './dead-letter-store';

export interface ReplayResult {
  status: 'replayed';
  deadLetterId: string;
  deliveryId: string;
}

/**
 * Replays a dead letter: claims it in the database, then re-adds its job.
 * All error messages are fixed strings; underlying errors may contain
 * connection details and are never echoed (Req 7.13, 7.14).
 */
@Injectable()
export class DlqService {
  private readonly logger = new Logger(DlqService.name);

  constructor(
    private readonly store: DeadLetterStore,
    private readonly enqueuer: Enqueuer,
    private readonly clock: Clock,
  ) {}

  /** epos: the caller's repository allow-list (null = every repository). */
  async replay(id: string, repos: string[] | null): Promise<ReplayResult> {
    let claim: ClaimResult;
    try {
      claim = await this.store.claim(id, this.clock.now(), repos);
    } catch (err) {
      if (isConnectionError(err)) {
        throw new ServiceUnavailableException('Database unavailable');
      }
      throw err;
    }

    switch (claim.status) {
      case 'not_found':
        throw new NotFoundException('Dead letter not found');
      case 'already_replayed':
        throw new ConflictException('Dead letter already replayed');
      case 'no_event':
        throw new ConflictException('Dead letter has no event');
      case 'claimed':
        break;
    }

    const { deliveryId } = claim;
    let replaced: ReplaceResult;
    try {
      replaced = await this.enqueuer.replace(deliveryId);
    } catch {
      // Leave the dead letter open so it can be replayed later (Req 7.13).
      await this.unclaim(id);
      throw new ServiceUnavailableException('Queue unavailable');
    }

    if (replaced.status === 'busy') {
      await this.unclaim(id);
      throw new ConflictException('Event already queued');
    }

    return { status: 'replayed', deadLetterId: id, deliveryId };
  }

  /**
   * Best-effort revert of a claim. A failure here must not replace the
   * response the caller is about to get, so it is logged (without the
   * underlying message) and swallowed.
   */
  private async unclaim(id: string): Promise<void> {
    try {
      await this.store.unclaim(id);
    } catch {
      this.logger.error(`outcome=unclaim_failed dead_letter=${id}`);
    }
  }
}
