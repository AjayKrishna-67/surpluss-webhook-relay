import { EventsRepository } from '../../src/events/events.repository';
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

describe('retries', () => {
  let db: TestDatabase;
  let events: EventsRepository;
  const workers: WorkerService[] = [];
  const MAX_ATTEMPTS = 3;

  beforeAll(async () => {
    db = await createTestDatabase();
    events = new EventsRepository(db.pool);
  });

  beforeEach(() => {
    for (const id of ['worker-a', 'worker-b']) {
      const worker = createWorker(db, id, { maxAttempts: MAX_ATTEMPTS, backoffBaseMs: 100, backoffMaxMs: 1_000 });
      workers.push(worker);
      worker.start();
    }
  });

  afterEach(async () => {
    await Promise.all(workers.splice(0).map((worker) => worker.stop()));
    await resetTables(db.pool);
  });

  afterAll(async () => {
    await db.drop();
  });

  it('retries a temporary failure with growing backoff, then succeeds exactly once', async () => {
    const eventId = uniqueEventId('temporary');
    await storeEvent(db.pool, eventId, 'fail_then_succeed:2');

    const row = await waitForStatus(db.pool, eventId, 'succeeded');
    expect(row.attempts).toBe(3);
    expect(row.last_error).toBeNull();

    const attempts = await attemptRows(db.pool, eventId);
    expect(attempts.map((a) => [a.attempt_number, a.result])).toEqual([
      [1, 'failed'],
      [2, 'failed'],
      [3, 'succeeded'],
    ]);
    expect(attempts[0].error).toMatch(/Simulated failure on attempt 1/);

    // Backoff: base 100 ms doubling, +/-20% jitter. So at least 80 ms before
    // attempt 2 and at least 160 ms before attempt 3.
    const gapMs = (later: number, earlier: number) =>
      attempts[later].started_at.getTime() - attempts[earlier].finished_at!.getTime();
    expect(gapMs(1, 0)).toBeGreaterThanOrEqual(75);
    expect(gapMs(2, 1)).toBeGreaterThanOrEqual(155);

    expect(await processedOrderCount(db.pool, eventId)).toBe(1);
  });

  it('stops retrying once the budget is spent and marks the event permanently failed', async () => {
    const eventId = uniqueEventId('permanent');
    await storeEvent(db.pool, eventId, 'always_fail');

    const row = await waitForStatus(db.pool, eventId, 'failed');
    expect(row.attempts).toBe(MAX_ATTEMPTS);
    expect(row.budget_used).toBe(MAX_ATTEMPTS);
    expect(row.last_error).toMatch(/Simulated failure on attempt 3/);

    // Wait well past the longest possible backoff: nothing picks it up again.
    await sleep(1_300);
    expect((await eventRow(db.pool, eventId)).status).toBe('failed');
    const attempts = await attemptRows(db.pool, eventId);
    expect(attempts.map((a) => a.result)).toEqual(['failed', 'failed', 'failed']);
    expect(await processedOrderCount(db.pool, eventId)).toBe(0);
  });

  it('gives a manually retried event a fresh budget while attempt numbers keep counting up', async () => {
    // Needs 4 failures before it can succeed, but the budget is only 3.
    const eventId = uniqueEventId('manual-retry');
    await storeEvent(db.pool, eventId, 'fail_then_succeed:4');

    await waitForStatus(db.pool, eventId, 'failed');
    expect((await attemptRows(db.pool, eventId)).map((a) => a.attempt_number)).toEqual([1, 2, 3]);
    expect(await processedOrderCount(db.pool, eventId)).toBe(0);

    expect(await events.retryFailed(eventId)).toBe('retried');

    // Fresh budget of 3: attempt 4 fails (one failure charged), attempt 5 succeeds.
    const row = await waitForStatus(db.pool, eventId, 'succeeded');
    expect(row.attempts).toBe(5);
    expect(row.budget_used).toBe(1);
    expect(row.manual_retries).toBe(1);
    expect((await attemptRows(db.pool, eventId)).map((a) => [a.attempt_number, a.result])).toEqual([
      [1, 'failed'],
      [2, 'failed'],
      [3, 'failed'],
      [4, 'failed'],
      [5, 'succeeded'],
    ]);
    expect(await processedOrderCount(db.pool, eventId)).toBe(1);
  });

  it('keeps failing across manual retries when the failure count is far above the cap', async () => {
    const eventId = uniqueEventId('above-cap');
    await storeEvent(db.pool, eventId, 'fail_then_succeed:1000');

    await waitForStatus(db.pool, eventId, 'failed');
    expect(await events.retryFailed(eventId)).toBe('retried');
    // Wait until the second budget has been spent too (attempts 4..6).
    const row = await waitFor(async () => {
      const current = await eventRow(db.pool, eventId);
      return current.status === 'failed' && current.attempts === 2 * MAX_ATTEMPTS ? current : undefined;
    });

    expect(row.budget_used).toBe(MAX_ATTEMPTS);
    expect((await attemptRows(db.pool, eventId)).map((a) => a.attempt_number)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(await processedOrderCount(db.pool, eventId)).toBe(0);
  });

  it.each(['explode', 'slow:-1', 'fail_then_succeed', 'slow:5s'])(
    'fails an event whose simulate value (%s) is outside the contract on its first attempt, without retrying',
    async (simulate) => {
      const eventId = uniqueEventId('unsupported');
      await storeEvent(db.pool, eventId, simulate);

      const row = await waitForStatus(db.pool, eventId, 'failed');
      expect(row.attempts).toBe(1);
      expect(row.budget_used).toBe(1);
      expect(row.last_error).toContain(`Unsupported data.simulate value "${simulate}"`);
      expect(await processedOrderCount(db.pool, eventId)).toBe(0);
    },
  );

  it('only allows a manual retry of a permanently failed event', async () => {
    const succeeded = uniqueEventId('already-done');
    await storeEvent(db.pool, succeeded, 'ok');
    await waitForStatus(db.pool, succeeded, 'succeeded');

    expect(await events.retryFailed(succeeded)).toBe('not_failed');
    expect(await events.retryFailed('no-such-event')).toBe('not_found');

    // The refused retry changed nothing.
    expect((await eventRow(db.pool, succeeded)).status).toBe('succeeded');
    expect(await processedOrderCount(db.pool, succeeded)).toBe(1);
  });

  it('lets only one of several simultaneous manual retries through', async () => {
    const eventId = uniqueEventId('double-click');
    await storeEvent(db.pool, eventId, 'fail_then_succeed:3');
    await waitForStatus(db.pool, eventId, 'failed');

    const outcomes = await Promise.all(Array.from({ length: 8 }, () => events.retryFailed(eventId)));

    expect(outcomes.filter((outcome) => outcome === 'retried')).toHaveLength(1);
    const row = await waitForStatus(db.pool, eventId, 'succeeded');
    expect(row.attempts).toBe(4);
    expect(await processedOrderCount(db.pool, eventId)).toBe(1);
  });
});
