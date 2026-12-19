import { type Update, UpdateSource } from '../../src/stream/updates';

/** Test double: `push` delivers an update to every subscriber synchronously. */
export class FakeUpdateSource extends UpdateSource {
  private readonly handlers = new Set<(u: Update) => void>();
  closed = false;

  subscribe(handler: (update: Update) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  push(update: Update): void {
    for (const h of this.handlers) h(update);
  }

  get subscribers(): number {
    return this.handlers.size;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.handlers.clear();
  }
}
