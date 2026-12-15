import { buildJobOptions } from '../src/queue/job-options';

describe('buildJobOptions', () => {
  const DELIVERY_ID = '72d3162e-cc78-11e3-81ab-4c9367dc0958';
  const DELAY_MS = 1234;

  it('returns the exact options for every event job (Req 5.1, 5.2, 5.3, 6.9)', () => {
    expect(buildJobOptions(DELIVERY_ID, DELAY_MS)).toStrictEqual({
      jobId: DELIVERY_ID,
      attempts: 5,
      backoff: { type: 'exponential', delay: DELAY_MS, jitter: 0.5 },
      removeOnComplete: { age: 86400 },
      removeOnFail: false,
    });
  });

  it('uses the given delivery ID and delay rather than fixed values', () => {
    const options = buildJobOptions('other-delivery', 50);
    expect(options.jobId).toBe('other-delivery');
    expect(options.backoff).toStrictEqual({ type: 'exponential', delay: 50, jitter: 0.5 });
  });
});
