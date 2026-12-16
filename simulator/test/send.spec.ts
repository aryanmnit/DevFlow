import { isValidDeliveryId as apiIsValidDeliveryId } from '../../apps/api/src/webhooks/delivery-id';
import { verifySignature } from '../../apps/api/src/webhooks/signature';
import { loadServices } from '../src/config';
import { generate } from '../src/generator';
import type { SimEvent } from '../src/github-events';
import { buildRequest, isValidDeliveryId, sendAll, sendEvent } from '../src/send';

const SECRET = 'test-secret-not-real';
const events = JSON.parse(generate(loadServices(), { seed: 42 })['events.json']) as SimEvent[];

describe('sender', () => {
  it("signature verifies with the API's verifySignature", () => {
    for (const e of events.slice(0, 50)) {
      const { body, headers } = buildRequest(e, SECRET);
      expect(verifySignature(body, headers['x-hub-signature-256'], SECRET)).toBe(true);
      expect(verifySignature(body, headers['x-hub-signature-256'], 'other-secret')).toBe(false);
      expect(JSON.parse(body.toString('utf8'))).toEqual(e.payload);
    }
  });

  it("delivery ids are GUIDs that pass the API's isValidDeliveryId", () => {
    for (const e of events) {
      expect(e.delivery_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(apiIsValidDeliveryId(e.delivery_id)).toBe(true);
    }
    for (const id of ['', '123', 'a:b', 'x'.repeat(129), 'ok-id_1']) {
      expect(isValidDeliveryId(id)).toBe(apiIsValidDeliveryId(id));
    }
  });

  it('treats 202 as accepted and 200 as duplicate, retries 5xx, fails on 4xx', async () => {
    const statuses = [503, 202, 200, 401];
    const seen: Record<string, string>[] = [];
    const fetchImpl = (async (_url: string, init: { headers: Record<string, string>; body: Uint8Array }) => {
      seen.push(init.headers);
      expect(verifySignature(Buffer.from(init.body), init.headers['x-hub-signature-256'], SECRET)).toBe(true);
      return new Response(null, { status: statuses.shift() });
    }) as unknown as typeof fetch;
    const opts = { url: 'http://test/webhooks/github', secret: SECRET, fetchImpl, baseDelayMs: 1 };
    expect(await sendAll(events.slice(0, 2), opts)).toEqual({ accepted: 1, duplicate: 1 });
    await expect(sendEvent(events[2]!, opts)).rejects.toThrow('401');
    expect(seen).toHaveLength(4);
    expect(seen[0]!['x-github-delivery']).toBe(events[0]!.delivery_id);
    expect(seen[0]!['x-github-event']).toBe(events[0]!.event);
  });
});
