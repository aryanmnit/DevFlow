/** BullMQ queue name shared with the API producer. */
export const EVENTS_QUEUE = 'events';

/** Summary regeneration requests from the API (POST /incidents/:id/summarize). */
export const COPILOT_QUEUE = 'copilot';

/** Maximum length of the error text stored in dead_letters.error. */
export const DEAD_LETTER_ERROR_MAX = 2000;
