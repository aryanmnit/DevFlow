import { PermanentError } from './errors';

/** A row from the `events` table, as read by the worker. */
export interface StoredEvent {
  id: string;
  deliveryId: string;
  type: string;
  occurredAt: Date;
  payload: unknown;
}

/** The row the worker inserts into the `deployments` table. */
export interface DeploymentRow {
  eventId: string;
  sha: string;
  status: 'created';
  startedAt: Date;
  serviceId: null;
  finishedAt: null;
}

const ISO_8601 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseStartedAt(createdAt: unknown, fallback: Date): Date {
  if (typeof createdAt === 'string' && ISO_8601.test(createdAt)) {
    const ms = Date.parse(createdAt);
    if (Number.isFinite(ms)) return new Date(ms);
  }
  return fallback;
}

/** Returns null for non-deployment events. Throws PermanentError for invalid deployment payloads. */
export function toDeploymentRow(event: StoredEvent): DeploymentRow | null {
  if (event.type !== 'deployment') return null;

  const raw = isRecord(event.payload) ? event.payload.deployment : undefined;
  const deployment = isRecord(raw) ? raw : {};
  const sha = deployment.sha;
  if (typeof sha !== 'string' || sha.length === 0) {
    throw new PermanentError('deployment.sha missing');
  }

  return {
    eventId: event.id,
    sha,
    status: 'created',
    startedAt: parseStartedAt(deployment.created_at, event.occurredAt),
    serviceId: null,
    finishedAt: null,
  };
}
