import type { Logger } from '../logger';
import type { IncidentStore } from './incident-store';
import { scanRange, type DetectorPort } from './scanner';

export interface SchedulerOptions {
  intervalMs: number;
  lookbackMs: number;
  resolveQuietMs: number;
}

/**
 * Runs scanRange over [now - lookback, now] every intervalMs. Ticks never
 * overlap: the next one is scheduled after the previous one finishes.
 */
export class DetectionScheduler {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private stopped = false;

  constructor(
    private readonly deps: { detector: DetectorPort; store: IncidentStore; logger: Logger },
    private readonly opts: SchedulerOptions,
    private readonly now: () => number = Date.now,
  ) {}

  start(): void {
    this.schedule(0);
  }

  async tick(): Promise<void> {
    const to = this.now();
    try {
      const r = await scanRange(this.deps, new Date(to - this.opts.lookbackMs), new Date(to), this.opts.resolveQuietMs);
      if (r.incidentsCreated > 0 || r.incidentsResolved > 0 || r.failedSeries > 0) {
        this.deps.logger.info('detection scan', { ...r });
      }
    } catch (err) {
      this.deps.logger.error('detection scan failed', { error: err instanceof Error ? err.name : typeof err });
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await this.running;
  }

  private schedule(delay: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.running = this.tick().finally(() => {
        this.running = null;
        this.schedule(this.opts.intervalMs);
      });
    }, delay);
  }
}
