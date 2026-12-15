// Feature: week2-queue-processing, Property 4: Processing is idempotent
import fc from 'fast-check';
import type { DeploymentRow, StoredEvent } from '../src/deployment';
import { PermanentError } from '../src/errors';
import { EventProcessor } from '../src/processor';
import {
  InMemoryDeploymentRepository,
  InMemoryEventRepository,
} from './fakes/in-memory-repositories';

/**
 * Property 4: Processing is idempotent.
 * **Validates: Requirements 4.1, 4.7**
 *
 * Examples below cover Requirements 4.11, 9.5, 9.6, 9.7.
 */

const dateArb = fc.date({
  min: new Date('1970-01-01T00:00:00.000Z'),
  max: new Date('9999-12-31T00:00:00.000Z'),
  noInvalidDate: true,
});

const createdAtArb = fc.option(
  fc.oneof(
    dateArb.map((d) => d.toISOString()),
    fc.string(),
  ),
  { nil: undefined },
);

// Deployment events with a valid sha: processing must succeed on every call.
const deploymentPayloadArb = fc
  .tuple(fc.string({ minLength: 1 }), createdAtArb)
  .map(([sha, createdAt]) => ({
    action: 'created',
    deployment: createdAt === undefined ? { sha } : { sha, created_at: createdAt },
  }));

const otherTypeArb = fc
  .oneof(
    fc.constantFrom('pull_request', 'push', 'check_run', 'deployment_status', 'Deployment'),
    fc.string(),
  )
  .filter((t) => t !== 'deployment');

const storedEventArb: fc.Arbitrary<StoredEvent> = fc.oneof(
  fc.record({
    id: fc.uuid(),
    deliveryId: fc.uuid(),
    type: fc.constant('deployment'),
    occurredAt: dateArb,
    payload: deploymentPayloadArb,
  }),
  fc.record({
    id: fc.uuid(),
    deliveryId: fc.uuid(),
    type: otherTypeArb,
    occurredAt: dateArb,
    payload: fc.jsonValue(),
  }),
);

function setup(event?: StoredEvent): {
  events: InMemoryEventRepository;
  deployments: InMemoryDeploymentRepository;
  processor: EventProcessor;
} {
  const events = new InMemoryEventRepository();
  if (event) events.add(event);
  const deployments = new InMemoryDeploymentRepository();
  return { events, deployments, processor: new EventProcessor(events, deployments) };
}

describe('Property 4: Processing is idempotent', () => {
  it('n >= 1 process calls leave at most one row, equal to the first write', async () => {
    await fc.assert(
      fc.asyncProperty(storedEventArb, fc.integer({ min: 1, max: 10 }), async (event, n) => {
        const { deployments, processor } = setup(event);

        await expect(processor.process(event.deliveryId)).resolves.toBeUndefined();
        const first: DeploymentRow | undefined = deployments.get(event.id);
        const firstCopy = first ? { ...first } : undefined;

        for (let i = 1; i < n; i++) {
          await expect(processor.process(event.deliveryId)).resolves.toBeUndefined();
        }

        expect(deployments.size).toBeLessThanOrEqual(1);
        if (event.type === 'deployment') {
          expect(deployments.size).toBe(1);
          expect(deployments.get(event.id)).toEqual(firstCopy);
        } else {
          expect(deployments.size).toBe(0);
          expect(deployments.insertCalls).toBe(0);
        }
      }),
      { numRuns: 100 },
    );
  });
});

describe('EventProcessor examples', () => {
  const occurredAt = new Date('2024-05-01T12:00:00.000Z');

  it('loads the event by delivery ID and writes one deployment row (Req 4.1, 9.5)', async () => {
    const event: StoredEvent = {
      id: '42',
      deliveryId: 'd-1',
      type: 'deployment',
      occurredAt,
      payload: { deployment: { sha: 'abc123', created_at: '2024-05-01T11:59:00Z' } },
    };
    const { events, deployments, processor } = setup(event);

    await processor.process('d-1');

    expect(events.findCalls).toBe(1);
    expect(deployments.insertCalls).toBe(1);
    expect(deployments.all()).toEqual([
      {
        eventId: '42',
        sha: 'abc123',
        status: 'created',
        startedAt: new Date('2024-05-01T11:59:00Z'),
        serviceId: null,
        finishedAt: null,
      },
    ]);
  });

  it('throws PermanentError when no event row exists (Req 4.11, 9.6)', async () => {
    const { deployments, processor } = setup();

    await expect(processor.process('missing')).rejects.toBeInstanceOf(PermanentError);
    expect(deployments.insertCalls).toBe(0);
  });

  it('throws PermanentError when deployment.sha is missing (Req 9.6)', async () => {
    const event: StoredEvent = {
      id: '7',
      deliveryId: 'd-nosha',
      type: 'deployment',
      occurredAt,
      payload: { deployment: { environment: 'production' } },
    };
    const { deployments, processor } = setup(event);

    await expect(processor.process('d-nosha')).rejects.toBeInstanceOf(PermanentError);
    expect(deployments.insertCalls).toBe(0);
  });

  it('writes no rows for a non-deployment event (Req 9.7)', async () => {
    const event: StoredEvent = {
      id: '8',
      deliveryId: 'd-push',
      type: 'push',
      occurredAt,
      payload: { ref: 'refs/heads/main' },
    };
    const { deployments, processor } = setup(event);

    await expect(processor.process('d-push')).resolves.toBeUndefined();
    expect(deployments.insertCalls).toBe(0);
    expect(deployments.size).toBe(0);
  });
});
