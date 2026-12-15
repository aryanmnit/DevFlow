import * as fc from 'fast-check';
import { verifyAdminToken } from '../src/dlq/admin-token';

// The TS `import * as crypto` namespace has non-configurable getters, so spy on
// the underlying CommonJS module; the namespace getters read from it live.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const cryptoModule: typeof import('crypto') = require('crypto');

// Non-empty tokens. Well-formed strings only: Node encodes lone surrogates as
// U+FFFD, so two different JS strings could share bytes; the admin token comes
// from an env var and is always well-formed.
const tokenArb = fc.oneof(
  fc.string({ minLength: 1 }),
  fc.string({ minLength: 1, unit: 'grapheme' }),
);

// Replace one character of t with a different one.
const changeOneChar = (t: string): fc.Arbitrary<string> =>
  fc
    .tuple(fc.nat({ max: t.length - 1 }), fc.string({ minLength: 1, maxLength: 1 }))
    .map(([i, c]) => t.slice(0, i) + c + t.slice(i + 1));

// Headers built around t, including the exact one and near-misses.
const headerArb = (t: string): fc.Arbitrary<string | undefined> =>
  fc.oneof(
    fc.constant('Bearer ' + t),
    fc.constantFrom('bearer ', 'BEARER ', 'Bearer', 'Bearer  ', ' Bearer ', 'Basic ', 'Token ', '').map(
      (p) => p + t,
    ),
    fc.constantFrom(' ', '\t', '\n').map((ws) => 'Bearer ' + t + ws),
    fc.constantFrom(' ', '\t').map((ws) => 'Bearer ' + ws + t),
    changeOneChar(t).map((m) => 'Bearer ' + m),
    fc.string({ unit: 'grapheme' }).map((s) => 'Bearer ' + s),
    fc.string({ unit: 'grapheme' }),
    fc.constant(undefined),
  );

describe('verifyAdminToken (properties)', () => {
  afterEach(() => jest.restoreAllMocks());

  // Feature: week2-queue-processing, Property 7: Only the exact admin token is accepted
  // **Validates: Requirements 7.2**
  it('returns true iff the header is exactly "Bearer " + token', () => {
    fc.assert(
      fc.property(
        tokenArb.chain((t) => fc.tuple(fc.constant(t), headerArb(t))),
        ([t, h]) => {
          let result: boolean | undefined;
          expect(() => {
            result = verifyAdminToken(h, t);
          }).not.toThrow();
          expect(result).toBe(h === 'Bearer ' + t);
        },
      ),
      { numRuns: 100 },
    );
  });

  // **Validates: Requirements 7.3**
  it('calls timingSafeEqual only when supplied and expected byte lengths match', () => {
    const spy = jest.spyOn(cryptoModule, 'timingSafeEqual');
    const token = 'correct-admin-token';

    expect(verifyAdminToken('Bearer short', token)).toBe(false);
    expect(verifyAdminToken('Bearer ' + token + 'x', token)).toBe(false);
    expect(spy).not.toHaveBeenCalled();

    // Same byte length, different content.
    expect(verifyAdminToken('Bearer ' + 'x'.repeat(Buffer.byteLength(token)), token)).toBe(false);
    expect(spy).toHaveBeenCalledTimes(1);

    expect(verifyAdminToken('Bearer ' + token, token)).toBe(true);
    expect(spy).toHaveBeenCalledTimes(2);
  });
});
