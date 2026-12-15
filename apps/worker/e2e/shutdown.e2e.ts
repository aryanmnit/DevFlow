/**
 * Week 2 graceful shutdown check (Req 3.4).
 *
 * Sends SIGTERM to a worker process while it has an active job and asserts the
 * Attempt finishes, the deployment is written once, and the process exits 0.
 * Only run by `pnpm test:e2e`; needs Docker.
 *
 * Skipped on Windows: Node's `child.kill('SIGTERM')` calls TerminateProcess
 * there, which ends the process without delivering a catchable signal, so the
 * worker's SIGTERM handler can never run. The worker has no other shutdown
 * trigger, and adding a test-only one to production code is not justified.
 */
import { E2eHarness, deploymentPayload, newDeliveryId } from './harness';

/** Keeps the job `active` after its deployment write so SIGTERM lands mid-Attempt. */
const POST_WRITE_DELAY_MS = 4000;

const describePosix = process.platform === 'win32' ? describe.skip : describe;

describePosix('Week 2 worker graceful shutdown (e2e)', () => {
  const harness = new E2eHarness();

  beforeAll(async () => {
    await harness.start();
    await harness.startApi();
  });

  afterAll(async () => {
    await harness.stop();
  });

  function dumpLogs(): void {
    // Logs never contain secrets: the API and worker log outcomes and IDs only.
    process.stderr.write(`--- api logs ---\n${harness.api?.logs() ?? ''}\n`);
    process.stderr.write(`--- worker logs ---\n${harness.worker?.logs() ?? ''}\n`);
  }

  it('SIGTERM during an active job lets the job complete and exits with code 0', async () => {
    const startedAt = Date.now();
    const deliveryId = newDeliveryId();
    const sha = 'c'.repeat(40);
    const payload = deploymentPayload({ sha, createdAt: '2024-05-01T12:00:00Z' });

    try {
      const worker = harness.startWorker({ postWriteDelayMs: POST_WRITE_DELAY_MS });

      const ingest = await harness.sendWebhook(payload, deliveryId);
      expect(ingest.status).toBe(202);
      await harness.waitForJobState(deliveryId, ['active']);

      // With concurrency 1, a second job queued now waits behind the active one.
      const queuedId = newDeliveryId();
      const queued = await harness.sendWebhook(deploymentPayload({ sha: 'd'.repeat(40) }), queuedId);
      expect(queued.status).toBe(202);
      expect(await harness.getJobState(queuedId)).toBe('waiting');

      const signalledAt = Date.now();
      const exitCode = await worker.terminate('SIGTERM');
      const shutdownMs = Date.now() - signalledAt;

      // Req 3.4: the active Attempt finished before the process exited with code 0.
      expect(exitCode).toBe(0);
      expect(worker.logs()).toContain('shutdown complete');
      expect(await harness.getJobState(deliveryId)).toBe('completed');
      const job = await harness.queue.getJob(deliveryId);
      expect(job?.attemptsMade).toBe(1);

      const events = await harness.db.query<{ id: string }>(
        'SELECT id FROM events WHERE delivery_id = $1',
        [deliveryId],
      );
      expect(events.rowCount).toBe(1);
      const deployments = await harness.db.query<{ sha: string }>(
        'SELECT sha FROM deployments WHERE event_id = $1',
        [events.rows[0].id],
      );
      expect(deployments.rowCount).toBe(1);
      expect(deployments.rows[0].sha).toBe(sha);

      // Req 3.4: the worker stopped taking new Jobs; the queued job was never started.
      expect(await harness.getJobState(queuedId)).toBe('waiting');
      expect((await harness.queue.getJob(queuedId))?.attemptsMade).toBe(0);

      process.stdout.write(
        `shutdown scenario: ${Date.now() - startedAt} ms, shutdown took ${shutdownMs} ms, ` +
          `exit code=${exitCode}, deployments=${deployments.rowCount}\n`,
      );
    } catch (err) {
      dumpLogs();
      throw err;
    } finally {
      await harness.killWorker();
    }
  });
});
