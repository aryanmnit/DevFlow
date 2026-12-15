/**
 * An error that retrying cannot fix (for example, a missing event row or an
 * invalid deployment payload). The job handler converts it to BullMQ's
 * UnrecoverableError so the job fails after one attempt.
 */
export class PermanentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermanentError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}
