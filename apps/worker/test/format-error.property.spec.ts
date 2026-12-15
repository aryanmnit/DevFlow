import fc from 'fast-check';
import { formatDeadLetterError } from '../src/format-error';

const MAX = 2000;
const STACK_FRAME_LINE = /^\s*at\s/;
const URL_CREDENTIALS = /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s/?#]+@/;

function hasStackFrameLine(text: string): boolean {
  return text.split(/\r?\n/).some((line) => STACK_FRAME_LINE.test(line));
}

/** Lines that mix plain text, stack frames, and URLs with credentials. */
const lineArb = fc.oneof(
  fc.string({ maxLength: 200 }),
  fc.string({ maxLength: 40 }).map((s) => `    at ${s} (file.js:1:2)`),
  fc
    .tuple(fc.constantFrom('postgres', 'redis', 'https'), fc.stringMatching(/^[a-z0-9]{1,8}$/))
    .map(([scheme, user]) => `connect ${scheme}://${user}:secret@host/db failed`),
);

const multilineMessageArb = fc
  .array(lineArb, { maxLength: 30 })
  .map((lines) => lines.join('\n'));

/** Any thrown value: Errors with varied messages, Errors with odd messages, and non-Errors. */
const thrownArb: fc.Arbitrary<unknown> = fc.oneof(
  multilineMessageArb.map((m) => new Error(m)),
  fc.string({ minLength: 1500, maxLength: 6000 }).map((m) => new Error(m)),
  fc.anything().map((m) => {
    const e = new Error('x');
    Object.defineProperty(e, 'message', { value: m });
    return e;
  }),
  fc.anything(),
);

/** A single-line message with no URL credentials. */
const singleLineMessageArb = fc
  .string({ maxLength: 3000 })
  .filter((s) => !s.includes('\n') && !URL_CREDENTIALS.test(s));

describe('formatDeadLetterError', () => {
  // Feature: week2-queue-processing, Property 5: Dead-letter error text is bounded and has no stack frames
  // **Validates: Requirements 6.3, 6.7**
  it('Property 5: output is bounded, has no stack frames, and keeps a prefix of simple messages', () => {
    fc.assert(
      fc.property(thrownArb, (thrown) => {
        const out = formatDeadLetterError(thrown);
        expect(typeof out).toBe('string');
        expect(out.length).toBeLessThanOrEqual(MAX);
        expect(hasStackFrameLine(out)).toBe(false);
      }),
      { numRuns: 100 },
    );

    fc.assert(
      fc.property(singleLineMessageArb, (message) => {
        const out = formatDeadLetterError(new Error(message));
        expect(message.startsWith(out)).toBe(true);
      }),
      { numRuns: 100 },
    );
  });

  it('truncates a 5,000-character message to 2,000 characters', () => {
    const message = 'e'.repeat(5000);
    const out = formatDeadLetterError(new Error(message));
    expect(out).toHaveLength(MAX);
    expect(out).toBe(message.slice(0, MAX));
  });

  it('does not include stack content for an Error with a stack', () => {
    const err = new Error('query failed');
    err.stack = 'Error: query failed\n    at secretFunction (/app/src/db.ts:10:5)\n    at run (/app/src/main.ts:3:1)';
    const out = formatDeadLetterError(err);
    expect(out).toBe('query failed');
    expect(out).not.toContain('secretFunction');
    expect(out).not.toContain('/app/src');
  });

  it("returns 'Unknown error' for non-Error throws", () => {
    expect(formatDeadLetterError('boom')).toBe('Unknown error');
    expect(formatDeadLetterError({ message: 'boom' })).toBe('Unknown error');
    expect(formatDeadLetterError(undefined)).toBe('Unknown error');
    expect(formatDeadLetterError(42)).toBe('Unknown error');
  });

  it('masks URL credentials in the message', () => {
    const out = formatDeadLetterError(new Error('connect postgres://u:p@h/db refused'));
    expect(out).toBe('connect postgres://***@h/db refused');
    expect(out).not.toContain('u:p');
  });
});
