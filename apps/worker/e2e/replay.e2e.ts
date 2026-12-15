/**
 * Week 2 replay and chaos test (Req 10).
 *
 * Runs the built API and Worker as separate OS processes against TimescaleDB
 * and Redis containers. Only run by `pnpm test:e2e`; needs Docker.
 */
import {
  E2eHarness,
  EVENTS_QUEUE,
  deploymentPayload,
  newDeliveryId,
  waitFor,
  type WebhookResponse,
} from './harness';

const TOTAL_DELIVERIES = 1000;
const BATCH_SIZE = 50;
/** Kill and restart the worker after these 1-based batch numbers (Req 10.4). */
const KILL_AFTER_BATCHES = new Set([6, 13]);
/** Keeps a job `active` after its deployment write so a kill lands mid-Attempt. */
const SLOW_POST_WRITE_DELAY_MS = 3000;
/**
 * pg connect/query timeout for the outage scenario. A paused database accepts
 * TCP connections but never answers, so without a timeout the Attempt hangs.
 * Kept below WORKER_LOCK_DURATION_MS (2000) so the job is not treated as stalled.
 */
const DB_OUTAGE_TIMEOUT_MS = 1000;

describe('Week 2 queue processing (e2e)', () => {
  const harness = new E2eHarness();

  beforeAll(async () => {
    await harness.start();
    await harness.startApi();
  });

  afterAll(async () => {
    await harness.stop();
  });

  /** Prints process output when an assertion fails, to make failures diagnosable. */
  function dumpLogs(): void {
    // Logs never contain secrets: the API and worker log outcomes and IDs only.
    process.stderr.write(`--- api logs ---\n${harness.api?.logs() ?? ''}\n`);
    process.stderr.write(`--- worker logs ---\n${harness.worker?.logs() ?? ''}\n`);
  }

  it('1,000 deliveries of one webhook with worker kills yield one event and one deployment', async () => {
    const startedAt = Date.now();
    const deliveryId = newDeliveryId();
    const payload = deploymentPayload({ sha: 'a'.repeat(40), createdAt: '2024-05-01T12:00:00Z' });
    const responses: WebhookResponse[] = [];
    let kills = 0;

    try {
      // Req 3.2: the worker consumes jobs from the events queue.
      harness.startWorker({ postWriteDelayMs: SLOW_POST_WRITE_DELAY_MS });

      // Delivery 1, then kill the worker while the job is active (Req 10.5, 5.6).
      responses.push(await harness.sendWebhook(payload, deliveryId));
      await harness.waitForJobState(deliveryId, ['active']);
      await harness.restartWorker({ postWriteDelayMs: SLOW_POST_WRITE_DELAY_MS });
      kills++;

      // Remaining 999 in concurrent batches of 50, killing after batches 6 and 13 (Req 10.3, 10.4).
      let remaining = TOTAL_DELIVERIES - 1;
      let batch = 0;
      while (remaining > 0) {
        const size = Math.min(BATCH_SIZE, remaining);
        batch++;
        const results = await Promise.all(
          Array.from({ length: size }, () => harness.sendWebhook(payload, deliveryId)),
        );
        responses.push(...results);
        remaining -= size;
        if (KILL_AFTER_BATCHES.has(batch)) {
          await harness.restartWorker({ postWriteDelayMs: SLOW_POST_WRITE_DELAY_MS });
          kills++;
        }
      }

      // Final worker with no post-write delay; wait for the queue to drain.
      await harness.restartWorker({ postWriteDelayMs: 0 });
      kills++;
      await harness.waitForQueueIdle();

      expect(kills).toBeGreaterThanOrEqual(3);
      expect(responses).toHaveLength(TOTAL_DELIVERIES);

      // Req 10.9: exactly one 202 accepted, the rest 200 duplicate.
      const accepted = responses.filter(
        (r) => r.status === 202 && (r.body as { status?: string })?.status === 'accepted',
      );
      const duplicates = responses.filter(
        (r) => r.status === 200 && (r.body as { status?: string })?.status === 'duplicate',
      );
      expect(accepted).toHaveLength(1);
      expect(duplicates).toHaveLength(TOTAL_DELIVERIES - 1);

      // Req 10.6: exactly one events row.
      const events = await harness.db.query<{ id: string }>(
        'SELECT id FROM events WHERE delivery_id = $1',
        [deliveryId],
      );
      expect(events.rowCount).toBe(1);
      const eventId = events.rows[0].id;

      // Req 10.7: exactly one deployments row for it, with the mapped fields.
      const deployments = await harness.db.query<{
        sha: string;
        status: string;
        started_at: Date;
        service_id: string | null;
        finished_at: Date | null;
      }>(
        'SELECT sha, status, started_at, service_id, finished_at FROM deployments WHERE event_id = $1',
        [eventId],
      );
      expect(deployments.rowCount).toBe(1);
      expect(deployments.rows[0]).toMatchObject({
        sha: 'a'.repeat(40),
        status: 'created',
        service_id: null,
        finished_at: null,
      });
      expect(deployments.rows[0].started_at.toISOString()).toBe('2024-05-01T12:00:00.000Z');
      const allDeployments = await harness.db.query<{ n: string }>('SELECT count(*) AS n FROM deployments');
      expect(Number(allDeployments.rows[0].n)).toBe(1);

      // Req 10.8: no dead letters.
      const deadLetters = await harness.db.query<{ n: string }>('SELECT count(*) AS n FROM dead_letters');
      expect(Number(deadLetters.rows[0].n)).toBe(0);

      // The API and worker share the queue name: the job lives under `events` and completed.
      expect(harness.queue.name).toBe(EVENTS_QUEUE);
      const job = await harness.queue.getJob(deliveryId);
      expect(job).toBeDefined();
      expect(job?.data).toEqual({ deliveryId });
      expect(await job?.getState()).toBe('completed');

      process.stdout.write(
        `replay scenario: ${Date.now() - startedAt} ms, kills=${kills}, ` +
          `202=${accepted.length}, 200 duplicate=${duplicates.length}, events=${events.rowCount}, ` +
          `deployments=${deployments.rowCount}, dead_letters=${deadLetters.rows[0].n}, ` +
          `attemptsMade=${job?.attemptsMade}\n`,
      );
    } catch (err) {
      dumpLogs();
      throw err;
    } finally {
      await harness.killWorker();
    }
  });

  it('a deployment without sha is dead-lettered after one attempt and can be replayed once', async () => {
    const startedAt = Date.now();
    const deliveryId = newDeliveryId();
    const payload = deploymentPayload({ createdAt: '2024-05-01T12:00:00Z' }); // no sha

    interface DeadLetterRow {
      id: string;
      attempts: number;
      error: string;
      failed_at: Date;
      replayed_at: Date | null;
    }
    const deadLettersFor = async (eventId: string): Promise<DeadLetterRow[]> =>
      (
        await harness.db.query<DeadLetterRow>(
          'SELECT id, attempts, error, failed_at, replayed_at FROM dead_letters WHERE event_id = $1 ORDER BY id',
          [eventId],
        )
      ).rows;
    /** The dead letter is written after the job fails, so wait on the row count. */
    const waitForDeadLetters = (eventId: string, count: number): Promise<DeadLetterRow[]> =>
      waitFor(`${count} dead letter(s) for event ${eventId}`, async () => {
        const rows = await deadLettersFor(eventId);
        const open = rows.filter((r) => r.replayed_at === null);
        return rows.length === count && open.length === 1 ? rows : undefined;
      });

    try {
      harness.startWorker({ postWriteDelayMs: 0 });

      const ingest = await harness.sendWebhook(payload, deliveryId);
      expect(ingest.status).toBe(202);
      const events = await harness.db.query<{ id: string }>(
        'SELECT id FROM events WHERE delivery_id = $1',
        [deliveryId],
      );
      expect(events.rowCount).toBe(1);
      const eventId = events.rows[0].id;

      // Req 5.5, 6.1, 6.2, 10.10: Permanent_Error -> failed after 1 attempt -> 1 dead letter.
      await harness.waitForJobState(deliveryId, ['failed']);
      const first = await waitForDeadLetters(eventId, 1);
      expect(first).toHaveLength(1);
      expect(first[0].attempts).toBe(1);
      expect(first[0].replayed_at).toBeNull();
      expect(first[0].error).toContain('deployment.sha missing');
      expect(first[0].error).not.toMatch(/^\s*at\s/m);

      // Req 7.10, 10.11: replay -> new job with the same id fails again -> 1 open + 1 replayed.
      const replay = await harness.replayDeadLetter(first[0].id);
      expect(replay.status).toBe(202);
      expect(replay.body).toEqual({ status: 'replayed', deadLetterId: first[0].id, deliveryId });

      const second = await waitForDeadLetters(eventId, 2);
      const secondOpen = second.filter((r) => r.replayed_at === null);
      const secondReplayed = second.filter((r) => r.replayed_at !== null);
      expect(secondOpen).toHaveLength(1);
      expect(secondReplayed).toHaveLength(1);
      expect(secondReplayed[0].id).toBe(first[0].id);
      expect(secondOpen[0].attempts).toBe(1);
      expect(await harness.getJobState(deliveryId)).toBe('failed');

      // Req 7.12: two concurrent replays of the new open dead letter -> one 202, one 409.
      const concurrent = await Promise.all([
        harness.replayDeadLetter(secondOpen[0].id),
        harness.replayDeadLetter(secondOpen[0].id),
      ]);
      const statuses = concurrent.map((r) => r.status).sort();
      expect(statuses).toEqual([202, 409]);

      // Let the replayed job fail and be dead-lettered so teardown sees a settled queue.
      const third = await waitForDeadLetters(eventId, 3);
      await harness.waitForQueueIdle();
      expect(third.filter((r) => r.replayed_at !== null)).toHaveLength(2);

      // No deployment row was written for the invalid payload.
      const deployments = await harness.db.query('SELECT 1 FROM deployments WHERE event_id = $1', [eventId]);
      expect(deployments.rowCount).toBe(0);

      process.stdout.write(
        `dead-letter scenario: ${Date.now() - startedAt} ms, dead_letters=${third.length}, ` +
          `concurrent replay statuses=${statuses.join(',')}\n`,
      );
    } catch (err) {
      dumpLogs();
      throw err;
    } finally {
      await harness.killWorker();
    }
  });

  it('a database outage during an attempt is retried with backoff and the job completes', async () => {
    const startedAt = Date.now();
    const deliveryId = newDeliveryId();
    const sha = 'b'.repeat(40);
    const payload = deploymentPayload({ sha, createdAt: '2024-05-01T12:00:00Z' });

    try {
      // No worker is running, so the job waits in the queue while the API stores the event.
      expect(harness.worker?.running ?? false).toBe(false);
      const ingest = await harness.sendWebhook(payload, deliveryId);
      expect(ingest.status).toBe(202);
      const events = await harness.db.query<{ id: string }>(
        'SELECT id FROM events WHERE delivery_id = $1',
        [deliveryId],
      );
      expect(events.rowCount).toBe(1);
      const eventId = events.rows[0].id;
      expect(await harness.getJobState(deliveryId)).toBe('waiting');

      // Take the database down, then let a worker pick up the job: the Attempt runs
      // against an unresponsive database and fails on the pg timeout (Retryable_Error).
      await harness.pauseDatabase();
      harness.startWorker({ postWriteDelayMs: 0, dbTimeoutMs: DB_OUTAGE_TIMEOUT_MS });
      await harness.waitForJobState(deliveryId, ['active']);

      // Req 5.4: the failed Attempt is scheduled again rather than failed for good.
      const firstFailure = await waitFor(
        'the first failed attempt during the outage',
        async () => {
          const job = await harness.queue.getJob(deliveryId);
          return job && job.attemptsMade >= 1 ? job : undefined;
        },
        { timeoutMs: 30_000, intervalMs: 50 },
      );
      const stateAfterFailure = await firstFailure.getState();
      expect(['delayed', 'waiting', 'active']).toContain(stateAfterFailure);
      expect(firstFailure.failedReason).toMatch(/timeout/i);

      // Bring the database back; a later Attempt succeeds.
      await harness.unpauseDatabase();
      await harness.waitForJobState(deliveryId, ['completed', 'failed']);
      await harness.waitForQueueIdle();

      const job = await harness.queue.getJob(deliveryId);
      expect(await job?.getState()).toBe('completed');
      expect(job?.attemptsMade).toBeGreaterThanOrEqual(2);

      const deployments = await harness.db.query<{ sha: string }>(
        'SELECT sha FROM deployments WHERE event_id = $1',
        [eventId],
      );
      expect(deployments.rowCount).toBe(1);
      expect(deployments.rows[0].sha).toBe(sha);

      const deadLetters = await harness.db.query('SELECT 1 FROM dead_letters WHERE event_id = $1', [eventId]);
      expect(deadLetters.rowCount).toBe(0);

      process.stdout.write(
        `retry scenario: ${Date.now() - startedAt} ms, state after first failure=${stateAfterFailure}, ` +
          `attemptsMade=${job?.attemptsMade}, deployments=${deployments.rowCount}, ` +
          `dead_letters=${deadLetters.rowCount}\n`,
      );
    } catch (err) {
      dumpLogs();
      throw err;
    } finally {
      await harness.unpauseDatabase();
      await harness.killWorker();
    }
  });
});
