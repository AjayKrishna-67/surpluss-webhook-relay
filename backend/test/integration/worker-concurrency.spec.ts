import { EventsRepository } from '../../src/events/events.repository';
import { EventsService } from '../../src/events/events.service';
import { ClaimedEvent, QueueRepository } from '../../src/worker/queue.repository';
import { WorkerService } from '../../src/worker/worker.service';
import {
  attemptRows,
  createTestDatabase,
  createWorker,
  processedOrderCount,
  resetTables,
  storeEvent,
  TestDatabase,
  testConfig,
  uniqueEventId,
  waitFor,
  waitForStatus,
} from '../helpers/test-database';

describe('workers under concurrency', () => {
  let db: TestDatabase;
  let queue: QueueRepository;
  const workers: WorkerService[] = [];

  const startWorker = (id: string, overrides = {}): WorkerService => {
    const worker = createWorker(db, id, overrides);
    workers.push(worker);
    worker.start();
    return worker;
  };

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

  it('never hands the same event to two workers, however hard they race for it', async () => {
    const total = 300;
    const eventIds = Array.from({ length: total }, () => uniqueEventId('race'));
    await db.pool.query(
      `INSERT INTO webhook_events (event_id, type, payload)
       SELECT id, 'order.created', jsonb_build_object('data', jsonb_build_object('orderId', id))
         FROM unnest($1::text[]) AS id`,
      [eventIds],
    );

    // Eight claimers hammer the queue in small batches until it is empty.
    const claimLoop = async (workerId: string): Promise<ClaimedEvent[]> => {
      const mine: ClaimedEvent[] = [];
      for (;;) {
        const batch = await queue.claim(workerId, 7, 60_000);
        if (batch.length === 0) return mine;
        mine.push(...batch);
      }
    };
    const perWorker = await Promise.all(Array.from({ length: 8 }, (_, i) => claimLoop(`racer-${i}`)));
    const allClaims = perWorker.flat();

    // Every event was claimed, and none of them twice.
    expect(allClaims).toHaveLength(total);
    expect(new Set(allClaims.map((claim) => claim.eventId)).size).toBe(total);
    expect(allClaims.every((claim) => claim.attempt === 1)).toBe(true);
    // The race was real: the work was actually spread over several claimers.
    expect(perWorker.filter((claims) => claims.length > 0).length).toBeGreaterThan(1);

    // The database agrees: one attempt row per event, each event held by exactly one worker.
    const { rows } = await db.pool.query<{ events: number; attempts: number; max_attempts: number }>(
      `SELECT (SELECT count(*)::int FROM webhook_events WHERE status = 'processing') AS events,
              (SELECT count(*)::int FROM processing_attempts)                        AS attempts,
              (SELECT max(attempts)::int FROM webhook_events)                        AS max_attempts`,
    );
    expect(rows[0]).toEqual({ events: total, attempts: total, max_attempts: 1 });
  });

  it('writes exactly one business row when the same event is delivered many times at once', async () => {
    const events = new EventsService(new EventsRepository(db.pool), testConfig(db.url));
    startWorker('worker-a');
    startWorker('worker-b');

    const eventId = uniqueEventId('duplicate');
    const delivery = (orderId: string) =>
      events.ingest({ eventId, type: 'order.created', data: { orderId, simulate: 'ok' } });

    // 40 simultaneous deliveries, each with a different payload, while both workers are polling.
    const results = await Promise.all(Array.from({ length: 40 }, (_, i) => delivery(`ORD-${i}`)));

    // Exactly one delivery was stored; the other 39 were acknowledged as duplicates.
    expect(results.filter((result) => !result.duplicate)).toHaveLength(1);
    expect(results.every((result) => result.eventId === eventId)).toBe(true);

    await waitForStatus(db.pool, eventId, 'succeeded');
    // Late re-deliveries after processing change nothing either.
    await Promise.all(Array.from({ length: 10 }, () => delivery('ORD-late')));

    expect(await processedOrderCount(db.pool, eventId)).toBe(1);
    expect(await attemptRows(db.pool, eventId)).toHaveLength(1);
    const { rows } = await db.pool.query('SELECT count(*)::int AS count FROM webhook_events WHERE event_id = $1', [eventId]);
    expect(rows[0].count).toBe(1);
  });

  it('processes independent slow events in parallel across both workers', async () => {
    const eventIds = Array.from({ length: 6 }, () => uniqueEventId('parallel'));
    for (const eventId of eventIds) await storeEvent(db.pool, eventId, 'slow:0.5');

    const startedAt = Date.now();
    startWorker('worker-a', { workerConcurrency: 3 });
    startWorker('worker-b', { workerConcurrency: 3 });
    await Promise.all(eventIds.map((eventId) => waitForStatus(db.pool, eventId, 'succeeded')));
    const elapsedMs = Date.now() - startedAt;

    // One after another this would take 6 x 0.5 s = 3 s.
    expect(elapsedMs).toBeLessThan(1_800);

    const attempts = (await Promise.all(eventIds.map((eventId) => attemptRows(db.pool, eventId)))).flat();
    expect(attempts).toHaveLength(6);
    expect(new Set(attempts.map((attempt) => attempt.worker_id))).toEqual(new Set(['worker-a', 'worker-b']));
    // All six were in flight at the same moment: the last one started before the first one finished.
    const lastStart = Math.max(...attempts.map((attempt) => attempt.started_at.getTime()));
    const firstFinish = Math.min(...attempts.map((attempt) => attempt.finished_at!.getTime()));
    expect(lastStart).toBeLessThan(firstFinish);
  });

  it('shares a handful of events arriving together between both workers', async () => {
    // Both workers are idle and polling when four slow events land at once,
    // as when someone sends a few by hand. Each worker claims one event per
    // poll, so the first to poll does not take all four.
    startWorker('worker-a');
    startWorker('worker-b');
    const eventIds = Array.from({ length: 4 }, () => uniqueEventId('handful'));
    await db.pool.query(
      `INSERT INTO webhook_events (event_id, type, payload)
       SELECT id, 'order.created', jsonb_build_object('data', jsonb_build_object('orderId', id, 'simulate', 'slow:0.4'))
         FROM unnest($1::text[]) AS id`,
      [eventIds],
    );

    await Promise.all(eventIds.map((eventId) => waitForStatus(db.pool, eventId, 'succeeded')));

    const attempts = (await Promise.all(eventIds.map((eventId) => attemptRows(db.pool, eventId)))).flat();
    expect(attempts).toHaveLength(4);
    expect(new Set(attempts.map((attempt) => attempt.worker_id))).toEqual(new Set(['worker-a', 'worker-b']));
  });

  it('respects the per-worker concurrency limit', async () => {
    const eventIds = Array.from({ length: 5 }, () => uniqueEventId('limit'));
    for (const eventId of eventIds) await storeEvent(db.pool, eventId, 'slow:0.3');

    const worker = startWorker('solo', { workerConcurrency: 2 });
    let peak = 0;
    await waitFor(async () => {
      peak = Math.max(peak, worker.activeCount);
      const { rows } = await db.pool.query(`SELECT count(*)::int AS done FROM webhook_events WHERE status = 'succeeded'`);
      return rows[0].done === eventIds.length;
    });

    expect(peak).toBe(2);
  });
});
