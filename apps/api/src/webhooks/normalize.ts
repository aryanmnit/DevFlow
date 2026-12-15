/**
 * Converts a verified GitHub webhook delivery into DevFlow's internal event shape.
 *
 * Pure function: no I/O, never throws for any JSON value (objects, arrays,
 * primitives, or null). The payload is passed through unchanged.
 */
export interface NormalizedEvent {
  deliveryId: string;
  type: string;
  actor: string | null;
  occurredAt: Date;
  payload: unknown;
  repository: { githubId: number; name: string } | null;
}

export interface NormalizeInput {
  deliveryId: string;
  eventType: string;
  payload: unknown;
  receivedAt: Date;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractActor(payload: unknown): string | null {
  if (!isRecord(payload)) return null;
  const sender = payload.sender;
  if (!isRecord(sender)) return null;
  return typeof sender.login === 'string' ? sender.login : null;
}

function extractRepository(payload: unknown): NormalizedEvent['repository'] {
  if (!isRecord(payload)) return null;
  const repo = payload.repository;
  if (!isRecord(repo)) return null;
  const id = repo.id;
  if (typeof id !== 'number') return null;
  const name = typeof repo.full_name === 'string' ? repo.full_name : String(id);
  return { githubId: id, name };
}

export function normalizeEvent(input: NormalizeInput): NormalizedEvent {
  const { deliveryId, eventType, payload, receivedAt } = input;
  return {
    deliveryId,
    type: eventType,
    actor: extractActor(payload),
    occurredAt: receivedAt,
    payload,
    repository: extractRepository(payload),
  };
}
