import * as fc from 'fast-check';
import { computeSignature, verifySignature } from '../src/webhooks/signature';

// Non-empty secrets: mix ASCII-ish strings with full-unicode (incl. astral) strings.
const secretArb = fc.oneof(
  fc.string({ minLength: 1 }),
  fc.string({ minLength: 1, unit: 'grapheme' }),
  fc.string({ minLength: 1, unit: 'binary' }),
);

// Bodies: arbitrary bytes, explicitly including the empty array.
const bodyArb = fc
  .oneof(fc.constant(new Uint8Array(0)), fc.uint8Array({ maxLength: 4096 }))
  .map((bytes) => Buffer.from(bytes));

describe('verifySignature (properties)', () => {
  // Feature: week1-foundation, Property 1: Correctly signed bodies are accepted
  // **Validates: Requirements 4.3, 7.1**
  it('accepts any body signed with computeSignature under the same secret', () => {
    fc.assert(
      fc.property(bodyArb, secretArb, (body, secret) => {
        expect(verifySignature(body, computeSignature(body, secret), secret)).toBe(true);
      }),
      { numRuns: 100 },
    );
  });

  // Feature: week1-foundation, Property 2: Tampered bodies and wrong secrets are rejected
  // **Validates: Requirements 4.8, 7.2, 7.3**
  it('rejects signatures made with a different secret', () => {
    // Two distinct JS strings can still be the same HMAC key: Node encodes
    // lone surrogates as U+FFFD, and HMAC zero-pads short keys, so trailing
    // NUL bytes do not change the key. Compare effective key bytes instead.
    const effectiveKey = (s: string): string =>
      Buffer.from(s, 'utf8').toString('hex').replace(/(00)+$/, '');

    fc.assert(
      fc.property(
        bodyArb,
        secretArb,
        secretArb,
        (body, secret, otherSecret) => {
          fc.pre(secret !== otherSecret && effectiveKey(secret) !== effectiveKey(otherSecret));
          expect(verifySignature(body, computeSignature(body, otherSecret), secret)).toBe(false);
        },
      ),
      { numRuns: 100 },
    );
  });

  it('rejects a body with any single byte changed after signing', () => {
    const tamperArb = fc
      .uint8Array({ minLength: 1, maxLength: 4096 })
      .chain((bytes) =>
        fc.record({
          body: fc.constant(Buffer.from(bytes)),
          index: fc.nat({ max: bytes.length - 1 }),
          delta: fc.integer({ min: 1, max: 255 }),
        }),
      );

    fc.assert(
      fc.property(tamperArb, secretArb, ({ body, index, delta }, secret) => {
        const mutated = Buffer.from(body);
        // (b + delta) mod 256 with delta in 1..255 always differs from b.
        mutated[index] = (body[index] + delta) % 256;
        expect(mutated[index]).not.toBe(body[index]);
        expect(verifySignature(mutated, computeSignature(body, secret), secret)).toBe(false);
      }),
      { numRuns: 100 },
    );
  });

  // Feature: week1-foundation, Property 3: Malformed signature headers are rejected without throwing
  // **Validates: Requirements 4.5, 4.7, 7.2**
  it('rejects any header other than the expected signature without throwing', () => {
    const hexChar = (upper: boolean) =>
      fc.constantFrom(...(upper ? '0123456789ABCDEF' : '0123456789abcdef').split(''));
    const hexArb = fc
      .tuple(fc.boolean(), fc.integer({ min: 0, max: 80 }))
      .chain(([upper, len]) =>
        fc.array(hexChar(upper), { minLength: len, maxLength: len }).map((cs) => cs.join('')),
      );

    const headerArb = fc.oneof(
      // (a) no sha256= prefix, including other algorithm prefixes
      fc
        .tuple(fc.constantFrom('', 'sha1=', 'sha512=', 'SHA256=', 'sha256', ' sha256='), fc.string())
        .map(([p, rest]) => p + rest),
      // (b) sha256= followed by hex of every length 0..80, lower or upper case
      hexArb.map((hex) => 'sha256=' + hex),
      // (c) arbitrary unicode, bare and behind the valid prefix (multi-byte tails)
      fc.string({ unit: 'binary' }),
      fc.string({ unit: 'binary' }).map((s) => 'sha256=' + s),
      fc.string({ unit: 'grapheme' }).map((s) => 'sha256=' + s),
    );

    fc.assert(
      fc.property(bodyArb, secretArb, headerArb, (body, secret, header) => {
        fc.pre(header !== computeSignature(body, secret));
        let result: boolean | undefined;
        expect(() => {
          result = verifySignature(body, header, secret);
        }).not.toThrow();
        expect(result).toBe(false);
      }),
      { numRuns: 100 },
    );
  });
});
