import * as fc from 'fast-check';
import { isValidDeliveryId } from '../src/webhooks/delivery-id';

// Independent reference predicate: explicit loop over UTF-16 code units,
// no regular expressions.
function referenceIsValid(s: string): boolean {
  if (s.length < 1 || s.length > 128) return false;
  let hasNonDigit = false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const isDigit = c >= 48 && c <= 57; // 0-9
    const isUpper = c >= 65 && c <= 90; // A-Z
    const isLower = c >= 97 && c <= 122; // a-z
    const isDashOrUnderscore = c === 45 || c === 95; // - _
    if (!(isDigit || isUpper || isLower || isDashOrUnderscore)) return false;
    if (!isDigit) hasNonDigit = true;
  }
  return hasNonDigit;
}

const ALLOWED = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'.split('');
const DIGITS = '0123456789'.split('');

const allowedChar = fc.constantFrom(...ALLOWED);
const digitChar = fc.constantFrom(...DIGITS);
// Mostly allowed characters with occasional disallowed ones (colon, spaces,
// other ASCII punctuation, and unicode including astral code points).
const mixedChar = fc.oneof(
  { weight: 8, arbitrary: allowedChar },
  { weight: 1, arbitrary: fc.constantFrom(':', ' ', '\t', '.', '/', '\n', '\u00e9', '\u0660') },
  { weight: 1, arbitrary: fc.string({ minLength: 1, maxLength: 1, unit: 'binary' }) },
);

const fromChars = (charArb: fc.Arbitrary<string>, minLength: number, maxLength: number) =>
  fc.array(charArb, { minLength, maxLength }).map((cs) => cs.join(''));

const idArb = fc.oneof(
  // Allowed characters only, lengths 0–200.
  fromChars(allowedChar, 0, 200),
  // Mixed alphabet, lengths 0–200.
  fromChars(mixedChar, 0, 200),
  // Digits only, lengths 0–200.
  fromChars(digitChar, 0, 200),
  // Allowed characters around the 128-character boundary.
  fromChars(allowedChar, 126, 130),
  // Arbitrary unicode strings.
  fc.string({ maxLength: 200, unit: 'binary' }),
);

describe('isValidDeliveryId (properties)', () => {
  // Feature: week2-queue-processing, Property 1: Delivery ID validation matches the job ID rules
  // **Validates: Requirements 2.7, 2.8, 2.9**
  it('matches the reference predicate for any string', () => {
    fc.assert(
      fc.property(idArb, (s) => {
        expect(isValidDeliveryId(s)).toBe(referenceIsValid(s));
      }),
      { numRuns: 100 },
    );
  });

  describe('examples', () => {
    it('accepts a GUID', () => {
      expect(isValidDeliveryId('72d3162e-cc78-11e3-81ab-4c9367dc0958')).toBe(true);
    });

    it('rejects an ID containing a colon', () => {
      expect(isValidDeliveryId('a:b')).toBe(false);
    });

    it('rejects an all-digit ID', () => {
      expect(isValidDeliveryId('12345')).toBe(false);
    });

    it('rejects a 129-character ID and accepts a 128-character one', () => {
      expect(isValidDeliveryId('a'.repeat(129))).toBe(false);
      expect(isValidDeliveryId('a'.repeat(128))).toBe(true);
    });

    it('rejects the empty string', () => {
      expect(isValidDeliveryId('')).toBe(false);
    });
  });
});
