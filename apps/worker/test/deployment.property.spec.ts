// Feature: week2-queue-processing, Property 3: Deployment mapping
import fc from 'fast-check';
import { toDeploymentRow, StoredEvent } from '../src/deployment';
import { PermanentError } from '../src/errors';

/**
 * Property 3: Deployment mapping.
 * **Validates: Requirements 4.2, 4.3, 4.4, 4.5, 4.6, 4.9, 4.10**
 *
 * Each generated field carries its expected outcome, decided by how the value
 * was built rather than by re-running the implementation's parsing logic.
 */

const ABSENT = Symbol('absent');
type Field<T> = { value: unknown | typeof ABSENT; expected: T };

const MIN_DATE = new Date('1970-01-01T00:00:00.000Z');
const MAX_DATE = new Date('9999-12-31T00:00:00.000Z');
const dateArb = fc.date({ min: MIN_DATE, max: MAX_DATE, noInvalidDate: true });

const nonStringArb = fc.oneof(
  fc.integer(),
  fc.double(),
  fc.boolean(),
  fc.constant(null),
  fc.constant(undefined),
  fc.array(fc.string(), { maxLength: 3 }),
  fc.dictionary(fc.string(), fc.string(), { maxKeys: 3 }),
);

// sha: expected is the sha string when valid, null when the mapping must throw.
const shaArb: fc.Arbitrary<Field<string | null>> = fc.oneof(
  fc.string({ minLength: 1 }).map((s) => ({ value: s, expected: s })),
  fc.constant({ value: '', expected: null }),
  nonStringArb.map((v) => ({ value: v, expected: null })),
  fc.constant({ value: ABSENT, expected: null }),
);

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

// created_at: expected is the parsed instant when valid ISO 8601, null to mean "fall back to occurredAt".
const validIsoArb: fc.Arbitrary<Field<Date | null>> = fc.oneof(
  // UTC with milliseconds, e.g. 2024-05-01T12:34:56.789Z
  dateArb.map((d) => ({ value: d.toISOString(), expected: d })),
  // UTC without fractional seconds
  dateArb.map((d) => {
    const whole = new Date(Math.floor(d.getTime() / 1000) * 1000);
    return { value: whole.toISOString().replace('.000Z', 'Z'), expected: whole };
  }),
  // Numeric offset, e.g. 2024-05-01T18:04:56.789+05:30
  fc
    .tuple(
      fc.date({
        min: new Date('1971-01-01T00:00:00.000Z'),
        max: new Date('9998-12-31T00:00:00.000Z'),
        noInvalidDate: true,
      }),
      fc.integer({ min: -14 * 60, max: 14 * 60 }),
    )
    .map(([d, offsetMin]) => {
      const local = new Date(d.getTime() + offsetMin * 60_000).toISOString().slice(0, -1);
      const sign = offsetMin < 0 ? '-' : '+';
      const abs = Math.abs(offsetMin);
      return { value: `${local}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`, expected: d };
    }),
);

const invalidStringArb: fc.Arbitrary<string> = fc.oneof(
  fc.constantFrom(
    '',
    'not-a-date',
    '2024-01-01',
    '2024-01-01 12:00:00Z',
    '2024-13-45T99:99:99Z',
    '1700000000000',
    'yesterday',
  ),
  // A leading letter guarantees the string is not ISO 8601.
  fc.string().map((s) => `x${s}`),
);

const createdAtArb: fc.Arbitrary<Field<Date | null>> = fc.oneof(
  validIsoArb,
  invalidStringArb.map((s) => ({ value: s, expected: null })),
  nonStringArb.map((v) => ({ value: v, expected: null })),
  fc.constant({ value: ABSENT, expected: null }),
);

interface PayloadCase {
  payload: unknown;
  expectedSha: string | null;
  expectedStart: Date | null;
}

function deploymentObject(sha: Field<unknown>, createdAt: Field<unknown>): Record<string, unknown> {
  const obj: Record<string, unknown> = { id: 1, environment: 'production' };
  if (sha.value !== ABSENT) obj.sha = sha.value;
  if (createdAt.value !== ABSENT) obj.created_at = createdAt.value;
  return obj;
}

const payloadArb: fc.Arbitrary<PayloadCase> = fc.oneof(
  // Well-formed shape: { deployment: {...} }
  fc.tuple(shaArb, createdAtArb).map(([sha, createdAt]) => ({
    payload: { action: 'created', deployment: deploymentObject(sha, createdAt) },
    expectedSha: sha.expected,
    expectedStart: createdAt.expected,
  })),
  // Payload is not an object: no sha reachable.
  fc
    .oneof(fc.constant(null), fc.string(), fc.integer(), fc.array(fc.integer(), { maxLength: 3 }))
    .map((payload) => ({ payload, expectedSha: null, expectedStart: null })),
  // `deployment` is missing or not an object: no sha reachable.
  fc
    .oneof(
      fc.constant(ABSENT),
      fc.constant(null),
      fc.string(),
      fc.integer(),
      fc.array(fc.string(), { maxLength: 3 }),
    )
    .map((deployment) => ({
      payload: deployment === ABSENT ? { action: 'created' } : { deployment },
      expectedSha: null,
      expectedStart: null,
    })),
);

const eventTypeArb = fc.oneof(
  fc.constant('deployment'),
  fc.constantFrom('pull_request', 'push', 'check_run', 'deployment_status', 'Deployment', ''),
  fc.string(),
);

describe('Property 3: Deployment mapping', () => {
  it('maps events to deployment rows, null, or PermanentError', () => {
    fc.assert(
      fc.property(
        fc.uuid(),
        fc.uuid(),
        eventTypeArb,
        dateArb,
        payloadArb,
        (id, deliveryId, type, occurredAt, pc) => {
          const event: StoredEvent = { id, deliveryId, type, occurredAt, payload: pc.payload };

          if (type !== 'deployment') {
            expect(toDeploymentRow(event)).toBeNull();
            return;
          }

          if (pc.expectedSha === null) {
            expect(() => toDeploymentRow(event)).toThrow(PermanentError);
            return;
          }

          const row = toDeploymentRow(event);
          expect(row).not.toBeNull();
          expect(row!.eventId).toBe(id);
          expect(row!.sha).toBe(pc.expectedSha);
          expect(row!.status).toBe('created');
          expect(row!.serviceId).toBeNull();
          expect(row!.finishedAt).toBeNull();
          expect(row!.startedAt).toBeInstanceOf(Date);
          expect(row!.startedAt.getTime()).toBe((pc.expectedStart ?? occurredAt).getTime());
        },
      ),
      { numRuns: 100 },
    );
  });
});
