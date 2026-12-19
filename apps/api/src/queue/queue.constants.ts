/** Name of the BullMQ queue shared by the API (producer) and the worker (consumer). */
export const EVENTS_QUEUE = 'events';

/** Job name used for every event job. */
export const EVENT_JOB_NAME = 'event';

/** Queue for summary regeneration requests (POST /incidents/:id/summarize); consumed by the worker. */
export const COPILOT_QUEUE = 'copilot';

export const COPILOT_JOB_NAME = 'summarize';

/** Redis pub/sub channel the worker publishes dashboard updates on. */
export const UPDATES_CHANNEL = 'devflow:updates';

/** Maximum attempts per job (Req 5.1). */
export const MAX_ATTEMPTS = 5;

/** Jitter factor for BullMQ's exponential backoff (Req 5.2). */
export const BACKOFF_JITTER = 0.5;
