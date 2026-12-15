// Example tests for isConnectionError (Requirement 6.9): connection-level
// failures map to 503, everything else (including query errors) does not.
import { isConnectionError } from '../src/webhooks/webhooks.service';

function errWithCode(code: string, message = `error ${code}`): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

describe('isConnectionError', () => {
  describe('returns true for connection failures', () => {
    it.each([
      'ECONNREFUSED',
      'ECONNRESET',
      'ETIMEDOUT',
      'ENOTFOUND',
      '08000',
      '08001',
      '08003',
      '08006',
      '57P01',
      '57P02',
      '57P03',
    ])('code %s', (code) => {
      expect(isConnectionError(errWithCode(code))).toBe(true);
    });

    it('pg-pool connection timeout (message only, no code)', () => {
      expect(isConnectionError(new Error('timeout exceeded when trying to connect'))).toBe(true);
    });

    it('AggregateError wrapping an ECONNREFUSED error', () => {
      const agg = new AggregateError(
        [errWithCode('ECONNREFUSED', 'connect ECONNREFUSED 127.0.0.1:5432')],
        'connect failed',
      );
      expect(isConnectionError(agg)).toBe(true);
    });
  });

  describe('returns false for non-connection failures', () => {
    it('unique violation 23505', () => {
      expect(isConnectionError(errWithCode('23505', 'duplicate key value'))).toBe(false);
    });

    it('generic Error', () => {
      expect(isConnectionError(new Error('something broke'))).toBe(false);
    });

    it('AggregateError with no connection errors inside', () => {
      expect(isConnectionError(new AggregateError([errWithCode('23505')], 'x'))).toBe(false);
    });

    it.each([
      ['null', null],
      ['undefined', undefined],
      ['string', 'ECONNREFUSED'],
    ])('non-error value: %s', (_label, value) => {
      expect(isConnectionError(value)).toBe(false);
    });
  });
});
