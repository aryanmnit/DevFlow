/** Name of the BullMQ queue shared by the API (producer) and the worker (consumer). */
export const EVENTS_QUEUE = 'events';

/** Job name used for every event job. */
export const EVENT_JOB_NAME = 'event';

/** Maximum attempts per job (Req 5.1). */
export const MAX_ATTEMPTS = 5;

/** Jitter factor for BullMQ's exponential backoff (Req 5.2). */
export const BACKOFF_JITTER = 0.5;
