// `import x = require()` yields the real module object (not an esModuleInterop
// namespace copy), so jest.spyOn here affects the calls made in signature.ts.
import crypto = require('crypto');
import { computeSignature, verifySignature } from '../src/webhooks/signature';

const SECRET = 'test-webhook-secret';
const BODY = Buffer.from(JSON.stringify({ action: 'opened', number: 42 }), 'utf8');

function hmacHex(body: Buffer, secret: string): string {
  return crypto.createHmac('sha256', secret).update(body).digest('hex');
}

describe('verifySignature (examples)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('accepts a valid sha256 signature over the raw body', () => {
    const header = `sha256=${hmacHex(BODY, SECRET)}`;
    expect(computeSignature(BODY, SECRET)).toBe(header);
    expect(verifySignature(BODY, header, SECRET)).toBe(true);
  });

  it('rejects a missing header', () => {
    expect(verifySignature(BODY, undefined, SECRET)).toBe(false);
  });

  it('rejects an empty header', () => {
    expect(verifySignature(BODY, '', SECRET)).toBe(false);
  });

  it('rejects a sha1= prefixed header', () => {
    const sha1 = crypto.createHmac('sha1', SECRET).update(BODY).digest('hex');
    expect(verifySignature(BODY, `sha1=${sha1}`, SECRET)).toBe(false);
  });

  it('rejects sha256= followed by only 63 hex chars', () => {
    const header = `sha256=${hmacHex(BODY, SECRET).slice(0, 63)}`;
    expect(verifySignature(BODY, header, SECRET)).toBe(false);
  });

  it('rejects when one byte of the body changes', () => {
    const header = computeSignature(BODY, SECRET);
    const tampered = Buffer.from(BODY);
    tampered[0] = tampered[0] ^ 0x01;
    expect(verifySignature(tampered, header, SECRET)).toBe(false);
  });

  it('rejects a signature computed with a different secret', () => {
    const header = computeSignature(BODY, 'some-other-secret');
    expect(verifySignature(BODY, header, SECRET)).toBe(false);
  });

  it('uses crypto.timingSafeEqual for a same-length header', () => {
    const spy = jest.spyOn(crypto, 'timingSafeEqual');
    const wrongButSameLength = `sha256=${'0'.repeat(64)}`;
    expect(verifySignature(BODY, wrongButSameLength, SECRET)).toBe(false);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('does not call crypto.timingSafeEqual for a wrong-length header', () => {
    const spy = jest.spyOn(crypto, 'timingSafeEqual');
    const header = `sha256=${hmacHex(BODY, SECRET).slice(0, 63)}`;
    expect(verifySignature(BODY, header, SECRET)).toBe(false);
    expect(spy).not.toHaveBeenCalled();
  });
});
