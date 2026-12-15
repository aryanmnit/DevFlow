import { DEAD_LETTER_ERROR_MAX } from './constants';

/** A line that looks like a V8 stack frame, e.g. "    at foo (file.js:1:2)". */
const STACK_FRAME_LINE = /^\s*at\s/;

/**
 * Userinfo in a URL authority: `scheme://user:pass@` or `scheme://user@`.
 * The userinfo part stops at whitespace or the start of the path, query, or
 * fragment. It is greedy, so an unencoded `@` inside a password is covered
 * up to the last `@` of the authority.
 */
const URL_CREDENTIALS = /([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s/?#]+@/g;

function readMessage(err: unknown): string {
  if (!(err instanceof Error)) return 'Unknown error';
  try {
    const message: unknown = err.message;
    return typeof message === 'string' ? message : 'Unknown error';
  } catch {
    // A throwing `message` getter must not break dead-letter writing.
    return 'Unknown error';
  }
}

/**
 * Builds the text stored in `dead_letters.error`.
 *
 * Uses only `err.message` (never `err.stack` or any payload), drops lines that
 * look like stack frames, masks URL credentials as `scheme://***@`, and
 * truncates last so the result is at most DEAD_LETTER_ERROR_MAX characters.
 */
export function formatDeadLetterError(err: unknown): string {
  const withoutFrames = readMessage(err)
    .split(/\r?\n/)
    .filter((line) => !STACK_FRAME_LINE.test(line))
    .join('\n');
  const masked = withoutFrames.replace(URL_CREDENTIALS, '$1***@');
  return masked.slice(0, DEAD_LETTER_ERROR_MAX);
}
