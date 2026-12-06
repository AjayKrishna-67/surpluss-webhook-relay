import { Logger } from '@nestjs/common';
import { Pool } from 'pg';
import { ClaimedEvent, LeaseLostError, QueueRepository } from '../../src/worker/queue.repository';
import { WorkerService } from '../../src/worker/worker.service';
import {
  attemptRows,
  createTestDatabase,
  createWorker,
  eventRow,
  processedOrderCount,
  resetTables,
  sleep,
  storeEvent,
  TestDatabase,
  uniqueEventId,
  waitFor,
  waitForStatus,
} from '../helpers/test-database';

/**
 * Crash recovery, driven against real PostgreSQL.
 *
 * A "crashed worker" is modelled the way the database sees one: a claim that
 * simply stops being heartbeated, or a database session that is killed in the
 * middle of a write. No mocks of the queue are involved.
 */
describe('crash recovery', () => {
  let db: TestDatabase;
  let queue: QueueRepository;
  const workers: WorkerService[] = [];
  const LEASE_MS = 300;

  const startWorker = (id: string, overrides = {}, workerQueue?: QueueRepository): WorkerService => {
    const worker = createWorker(db, id, { leaseMs: LEASE_MS, heartbeatMs: 75, ...overrides }, workerQueue);
    workers.push(worker);
    worker.start();
    return worker;
  };

  /** Claims the event as a worker that will never be heard from again. */
  const claimAndDie = async (eventId: string, deadWorkerId = 'dead-worker') => {
    const [claim] = await queue.claim(deadWorkerId, 1, LEASE_MS);
    expect(claim?.eventId).toBe(eventId);
    return claim;
  };

  const history = async (eventId: string) =>
    (await attemptRows(db.pool, eventId)).map((a) => [a.attempt_number, a.worker_id, a.result]);

  beforeAll(async () => {
    db = await createTestDatabase();
    queue = new QueueRepository(db.pool);
  });

  afterEach(async () => {
    await Promise.all(workers.splice(0).map((worker) => worker.stop()));
    await resetTables(db.pool);
  });

  afterAll(async () => {
    await db.drop();
  });

  it('recovers an event whose worker died after claiming it', async () => {
    const eventId = uniqueEventId('crash-after-claim');
    await storeEvent(db.pool, eventId, 'ok');
    await claimAndDie(eventId);

    const stuck = await eventRow(db.pool, eventId);
    expect(stuck.status).toBe('processing');
    expect(stuck.locked_by).toBe('dead-worker');

    startWorker('survivor');
    const row = await waitForStatus(db.pool, eventId, 'succeeded');

    expect(await history(eventId)).toEqual([
      [1, 'dead-worker', 'lease_expired'],
      [2, 'survivor', 'succeeded'],
    ]);
    const attempts = await attemptRows(db.pool, eventId);
    expect(attempts[0].error).toMatch(/dead-worker stopped heartbeating/);
    expect(attempts[0].finished_at).not.toBeNull();
    expect(row.budget_used).toBe(0); // a crash is not the event's failure
    expect(await processedOrderCount(db.pool, eventId)).toBe(1);
  });

  it('does not take an event back before its lease has expired', async () => {
    const eventId = uniqueEventId('lease-respected');
    await storeEvent(db.pool, eventId, 'ok');
    await queue.claim('slow-but-alive', 1, 60_000);

    startWorker('impatient');
    await sleep(LEASE_MS * 2);

    const row = await eventRow(db.pool, eventId);
    expect(row.status).toBe('processing');
    expect(row.locked_by).toBe('slow-but-alive');
    expect(await attemptRows(db.pool, eventId)).toHaveLength(1);
  });

  it('leaves nothing behind when the success write is cut off part-way, and recovers the event', async () => {
    const eventId = uniqueEventId('cut-off-write');
    await storeEvent(db.pool, eventId, 'ok');
    const claim = await claimAndDie(eventId, 'cut-off');

    // Another session holds the attempt row, so the worker's success statement
    // blocks in the middle: it has already rewritten the event row, and cannot
    // finish closing the attempt.
    const blocker = await db.pool.connect();
    const workerPool = new Pool({ connectionString: db.url, max: 1 });
    workerPool.on('error', () => undefined);
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT 1 FROM processing_attempts WHERE event_id = $1 FOR UPDATE', [eventId]);

      const write = new QueueRepository(workerPool)
        .completeSuccess(claim, `ORD-${eventId}`)
        .then(() => 'committed', (error: unknown) => error);
      const pid = await waitFor(
        async () => {
          const { rows } = await db.pool.query<{ pid: number }>(
            `SELECT pid FROM pg_stat_activity
              WHERE datname = current_database() AND pid <> pg_backend_pid()
                AND wait_event_type = 'Lock' AND query LIKE '%processed_orders%'`,
          );
          return rows[0]?.pid;
        },
        5_000,
        'the success write to block',
      );
      // The event row is already locked by the half-done statement...
      await expect(
        db.pool.query('SELECT 1 FROM webhook_events WHERE event_id = $1 FOR UPDATE NOWAIT', [eventId]),
      ).rejects.toMatchObject({ code: '55P03' });

      // ...when its session is killed, as a database restart or a cut connection would.
      await db.pool.query('SELECT pg_terminate_backend($1)', [pid]);
      expect(await write).toBeInstanceOf(Error);
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
      await workerPool.end().catch(() => undefined);
    }

    // PostgreSQL discarded the whole statement: no business row, no
    // "succeeded" mark, nothing half done.
    expect(await processedOrderCount(db.pool, eventId)).toBe(0);
    expect((await eventRow(db.pool, eventId)).status).toBe('processing');

    startWorker('survivor');
    await waitForStatus(db.pool, eventId, 'succeeded');

    expect(await processedOrderCount(db.pool, eventId)).toBe(1);
    expect((await attemptRows(db.pool, eventId)).map((a) => a.result)).toEqual(['lease_expired', 'succeeded']);
  });

  it('still ends with exactly one business row if the row was already written before the crash', async () => {
    // The single-statement write above means this state cannot arise from our
    // own code. It is forced here to prove the second line of defence: the
    // business insert is idempotent on event_id, so recovery is safe even
    // when "crashed after the business action" is taken literally.
    const eventId = uniqueEventId('row-already-written');
    await storeEvent(db.pool, eventId, 'ok');
    await claimAndDie(eventId);
    await db.pool.query('INSERT INTO processed_orders (order_id, event_id) VALUES ($1, $2)', [`ORD-${eventId}`, eventId]);

    startWorker('survivor');
    await waitForStatus(db.pool, eventId, 'succeeded');

    expect(await processedOrderCount(db.pool, eventId)).toBe(1);
  });

  it('rejects the result of a worker whose lease was taken over (fencing)', async () => {
    const eventId = uniqueEventId('fencing');
    await storeEvent(db.pool, eventId, 'ok');

    // Worker A claims, then stalls for longer than its lease.
    const staleClaim = await claimAndDie(eventId, 'worker-a');
    await sleep(LEASE_MS + 50);

    // The event is recovered and worker B claims it: attempt 2.
    const reaped = await queue.reapExpiredLeases();
    expect(reaped.map((r) => r.eventId)).toContain(eventId);
    const freshClaim = await waitFor(async () => (await queue.claim('worker-b', 1, LEASE_MS))[0], 2_000, 'worker-b to claim');
    expect(freshClaim.attempt).toBe(2);

    // Worker A wakes up and tries to report, first success, then failure.
    await expect(queue.completeSuccess(staleClaim, `ORD-${eventId}`)).rejects.toBeInstanceOf(LeaseLostError);
    await expect(queue.completeFailure(staleClaim, 'late failure', { kind: 'give_up' })).rejects.toBeInstanceOf(LeaseLostError);
    // Nor can it hand the event back.
    expect(await queue.releaseClaims([staleClaim], 'late shutdown')).toEqual([]);

    // Nothing A did was written, and B's claim is untouched.
    expect(await processedOrderCount(db.pool, eventId)).toBe(0);
    const row = await eventRow(db.pool, eventId);
    expect(row.status).toBe('processing');
    expect(row.locked_by).toBe('worker-b');

    // A's heartbeat cannot revive its claim either; B's can.
    expect((await queue.extendLeases([staleClaim], LEASE_MS)).size).toBe(0);
    expect((await queue.extendLeases([freshClaim], LEASE_MS)).size).toBe(1);

    await queue.completeSuccess(freshClaim, `ORD-${eventId}`);
    expect(await processedOrderCount(db.pool, eventId)).toBe(1);
    expect(await history(eventId)).toEqual([
      [1, 'worker-a', 'lease_expired'],
      [2, 'worker-b', 'succeeded'],
    ]);
  });

  it('commits one result when a stalled worker and its replacement both run the event', async () => {
    // The documented limitation, end to end: a worker that stops heartbeating
    // but keeps executing overlaps with the worker that takes the event over.
    // Both run the handler; the fence lets only the current attempt commit.
    const eventId = uniqueEventId('stalled-worker');
    await storeEvent(db.pool, eventId, 'slow:0.9');

    // One slot, no heartbeat and no sweeps after the first: the worker keeps
    // executing its attempt but never renews the lease or notices it is gone.
    startWorker('stalled', { heartbeatMs: 3_600_000, reapIntervalMs: 3_600_000, workerConcurrency: 1 });
    await waitFor(async () => (await eventRow(db.pool, eventId)).locked_by === 'stalled', 2_000, 'stalled worker to claim');
    startWorker('replacement');

    await waitForStatus(db.pool, eventId, 'succeeded');
    await sleep(200); // let the stalled worker's late report, already rejected by now, settle

    expect(await processedOrderCount(db.pool, eventId)).toBe(1);
    expect(await history(eventId)).toEqual([
      [1, 'stalled', 'lease_expired'],
      [2, 'replacement', 'succeeded'],
    ]);
    expect((await eventRow(db.pool, eventId)).status).toBe('succeeded');
  });

  it('stops running an event as soon as its own sweep finds that its lease has expired', async () => {
    // Every heartbeat fails, so this worker's lease on the slow event runs out
    // while it is still processing it. Its own sweep reaps the event, and the
    // worker must abandon the attempt at once rather than keep its only slot
    // busy for the full 5 seconds.
    class HeartbeatsFail extends QueueRepository {
      override async extendLeases(): Promise<Set<string>> {
        throw new Error('database unreachable');
      }
    }
    const eventId = uniqueEventId('self-reaped');
    await storeEvent(db.pool, eventId, 'slow:5');

    startWorker('cut-off', { workerConcurrency: 1 }, new HeartbeatsFail(db.pool));

    // A second attempt can only start once the first one has given up its slot.
    const attempts = await waitFor(
      async () => {
        const rows = await attemptRows(db.pool, eventId);
        return rows.length >= 2 ? rows : undefined;
      },
      2_000,
      'the abandoned attempt to free its slot',
    );
    expect(attempts[0].result).toBe('lease_expired');
    expect(await processedOrderCount(db.pool, eventId)).toBe(0);
  });

  it('never reaps its own live work, even when the database clock jumps past its leases', async () => {
    // Seen for real when the host went to sleep mid-run: the Docker VM froze,
    // and on resume the database clock had moved on by minutes while the
    // worker's monotonic clock had not. Every lease looked expired.
    const eventId = uniqueEventId('clock-jump');
    await storeEvent(db.pool, eventId, 'slow:0.8');

    class ClockJumpsAfterFirstSweep extends QueueRepository {
      jumped = false;
      override async reapExpiredLeases(batchSize?: number) {
        const reaped = await super.reapExpiredLeases(batchSize);
        if (!this.jumped) {
          // Right after this sweep, as far as the database can tell, the lease ran out an hour ago.
          const result = await db.pool.query(
            `UPDATE webhook_events SET lease_expires_at = now() - interval '1 hour'
              WHERE event_id = $1 AND status = 'processing'`,
            [eventId],
          );
          this.jumped = result.rowCount === 1;
        }
        return reaped;
      }
    }
    const clock = new ClockJumpsAfterFirstSweep(db.pool);

    // No timer heartbeat: only the renewal the worker does before each sweep can save the lease.
    startWorker('sleeper', { heartbeatMs: 3_600_000 }, clock);
    await waitForStatus(db.pool, eventId, 'succeeded');

    expect(clock.jumped).toBe(true);
    expect(await history(eventId)).toEqual([[1, 'sleeper', 'succeeded']]);
    expect(await processedOrderCount(db.pool, eventId)).toBe(1);
  });

  it('keeps an event that runs far longer than the lease, as long as its worker is alive', async () => {
    const eventId = uniqueEventId('slower-than-lease');
    await storeEvent(db.pool, eventId, 'slow:1.5'); // five lease lengths

    startWorker('worker-a');
    startWorker('worker-b');
    const startedAt = Date.now();
    await waitForStatus(db.pool, eventId, 'succeeded');

    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(1_500);
    const attempts = await attemptRows(db.pool, eventId);
    expect(attempts).toHaveLength(1); // never reclaimed: the heartbeat kept the lease alive
    expect(attempts[0].result).toBe('succeeded');
    expect(await processedOrderCount(db.pool, eventId)).toBe(1);
  });

  it('does not charge a crash to the retry budget: even with MAX_ATTEMPTS=1 another worker completes the event', async () => {
    const eventId = uniqueEventId('crash-with-budget-of-one');
    await storeEvent(db.pool, eventId, 'ok');
    await claimAndDie(eventId);

    startWorker('survivor', { maxAttempts: 1 });
    const row = await waitForStatus(db.pool, eventId, 'succeeded');

    expect(row.budget_used).toBe(0);
    expect(row.locked_by).toBeNull();
    expect(await history(eventId)).toEqual([
      [1, 'dead-worker', 'lease_expired'],
      [2, 'survivor', 'succeeded'],
    ]);
    expect(await processedOrderCount(db.pool, eventId)).toBe(1);
  });

  it('hands its events straight back on a clean stop, without charging the retry budget', async () => {
    const eventId = uniqueEventId('clean-stop');
    await storeEvent(db.pool, eventId, 'slow:0.6');

    // A long lease, to show that nothing waits for it to expire.
    const leaving = startWorker('leaving', { leaseMs: 60_000, heartbeatMs: 1_000 });
    await waitFor(async () => (await eventRow(db.pool, eventId)).locked_by === 'leaving', 2_000, 'the worker to claim');

    await leaving.stop();

    // Back in the queue the moment stop() returns.
    const row = await eventRow(db.pool, eventId);
    expect(row).toMatchObject({ status: 'pending', budget_used: 0, locked_by: null });
    const [released] = await attemptRows(db.pool, eventId);
    expect(released).toMatchObject({ worker_id: 'leaving', result: 'released' });
    expect(released.error).toMatch(/leaving shut down/);

    startWorker('successor');
    await waitForStatus(db.pool, eventId, 'succeeded');
    expect(await history(eventId)).toEqual([
      [1, 'leaving', 'released'],
      [2, 'successor', 'succeeded'],
    ]);
    expect(await processedOrderCount(db.pool, eventId)).toBe(1);
  });

  it('retries writing a result after a database error instead of redoing the work', async () => {
    class FlakyWrites extends QueueRepository {
      failuresLeft = 2;
      override async completeSuccess(claim: ClaimedEvent, orderId: string): Promise<void> {
        if (this.failuresLeft-- > 0) throw new Error('Connection terminated unexpectedly');
        return super.completeSuccess(claim, orderId);
      }
    }
    const eventId = uniqueEventId('flaky-write');
    await storeEvent(db.pool, eventId, 'ok');

    startWorker('flaky', {}, new FlakyWrites(db.pool));
    await waitForStatus(db.pool, eventId, 'succeeded');

    // One attempt: the lease was held through the outage and the work was not repeated.
    expect(await history(eventId)).toEqual([[1, 'flaky', 'succeeded']]);
    expect(await processedOrderCount(db.pool, eventId)).toBe(1);
  });

  it('recognises its own committed write when the answer to it was lost', async () => {
    class LostAnswer extends QueueRepository {
      answered = false;
      override async completeSuccess(claim: ClaimedEvent, orderId: string): Promise<void> {
        await super.completeSuccess(claim, orderId);
        if (!this.answered) {
          this.answered = true;
          throw new Error('Connection terminated unexpectedly'); // committed, but the reply never arrived
        }
      }
    }
    const eventId = uniqueEventId('lost-answer');
    await storeEvent(db.pool, eventId, 'ok');

    const worker = createWorker(db, 'unlucky', { leaseMs: LEASE_MS, heartbeatMs: 75 }, new LostAnswer(db.pool));
    workers.push(worker);
    const logged = jest.spyOn((worker as unknown as { logger: Logger }).logger, 'log');
    worker.start();
    await waitForStatus(db.pool, eventId, 'succeeded');
    await waitFor(async () => worker.activeCount === 0, 5_000, 'the retried write to finish');

    expect(logged).toHaveBeenCalledWith(expect.stringMatching(/already recorded by an earlier try/));
    expect(await history(eventId)).toEqual([[1, 'unlucky', 'succeeded']]);
    expect(await processedOrderCount(db.pool, eventId)).toBe(1);
  });

  it('lets several workers sweep for expired leases at once without double-recovering any', async () => {
    const eventIds = Array.from({ length: 40 }, () => uniqueEventId('mass-crash'));
    for (const eventId of eventIds) await storeEvent(db.pool, eventId, 'ok');
    const claimed = await queue.claim('dead-worker', eventIds.length, 1);
    expect(claimed).toHaveLength(eventIds.length);
    await sleep(20);

    const sweeps = await Promise.all(Array.from({ length: 6 }, () => queue.reapExpiredLeases(100)));

    const recovered = sweeps.flat().map((lease) => lease.eventId);
    expect(recovered).toHaveLength(eventIds.length);
    expect(new Set(recovered).size).toBe(eventIds.length);
  });
});
