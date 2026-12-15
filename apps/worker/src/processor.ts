import { toDeploymentRow } from './deployment';
import { PermanentError } from './errors';
import type { DeploymentRepository, EventRepository } from './repositories';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Runs one Attempt for a job: load the event, write its deployment row if any. */
export class EventProcessor {
  constructor(
    private readonly events: EventRepository,
    private readonly deployments: DeploymentRepository,
    private readonly postWriteDelayMs = 0,
  ) {}

  async process(deliveryId: string): Promise<void> {
    const event = await this.events.findByDeliveryId(deliveryId);
    if (!event) throw new PermanentError('event not found');
    const row = toDeploymentRow(event);
    // Duplicate detection is left to the UNIQUE (event_id) constraint (Req 4.8).
    if (row) await this.deployments.insertIfAbsent(row);
    if (this.postWriteDelayMs > 0) await sleep(this.postWriteDelayMs);
  }
}
