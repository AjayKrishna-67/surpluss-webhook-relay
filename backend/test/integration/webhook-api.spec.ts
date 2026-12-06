import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { ApiModule } from '../../src/api.module';
import { APP_CONFIG } from '../../src/config/app-config';
import { WorkerService } from '../../src/worker/worker.service';
import {
  createTestDatabase,
  createWorker,
  eventRow,
  resetTables,
  TestDatabase,
  testConfig,
  uniqueEventId,
  waitForStatus,
} from '../helpers/test-database';

/** The real Nest application over HTTP, against a real database. */
describe('HTTP API', () => {
  let db: TestDatabase;
  let app: INestApplication;
  const workers: WorkerService[] = [];

  const webhook = (eventId: string, data: Record<string, unknown> = {}) => ({
    eventId,
    type: 'order.created',
    data: { orderId: 'ORD-1001', customerId: 'CUS-42', ...data },
  });
  const post = (body: unknown) => request(app.getHttpServer()).post('/webhooks').send(body as object);
  const countEvents = async (): Promise<number> =>
    (await db.pool.query('SELECT count(*)::int AS count FROM webhook_events')).rows[0].count;

  beforeAll(async () => {
    db = await createTestDatabase();
    const moduleRef = await Test.createTestingModule({ imports: [ApiModule] })
      .overrideProvider(APP_CONFIG)
      .useValue(testConfig(db.url))
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterEach(async () => {
    await Promise.all(workers.splice(0).map((worker) => worker.stop()));
    await resetTables(db.pool);
  });

  afterAll(async () => {
    await app.close();
    await db.drop();
  });

  describe('POST /webhooks', () => {
    it('stores a new event and answers 202', async () => {
      const eventId = uniqueEventId('new');
      const response = await post(webhook(eventId, { simulate: 'fail_then_succeed:2' })).expect(202);

      expect(response.body).toEqual({ eventId, duplicate: false });
      const row = await eventRow(db.pool, eventId);
      expect(row.status).toBe('pending');
      // The whole body is stored, including fields this service does not use.
      expect(row.payload).toEqual(webhook(eventId, { simulate: 'fail_then_succeed:2' }));
    });

    it('answers 202 to a duplicate and keeps the first payload when the later one differs', async () => {
      const eventId = uniqueEventId('dup');
      await post(webhook(eventId, { orderId: 'ORD-FIRST' })).expect(202);

      const second = await post(webhook(eventId, { orderId: 'ORD-SECOND', simulate: 'always_fail' })).expect(202);

      expect(second.body).toEqual({ eventId, duplicate: true });
      expect(await countEvents()).toBe(1);
      expect((await eventRow(db.pool, eventId)).payload.data.orderId).toBe('ORD-FIRST');
    });

    it('answers 202 to every one of 50 simultaneous deliveries and stores a single event', async () => {
      const eventId = uniqueEventId('burst-dup');

      const responses = await Promise.all(
        Array.from({ length: 50 }, (_, i) => post(webhook(eventId, { orderId: `ORD-${i}` }))),
      );

      expect(responses.map((response) => response.status)).toEqual(Array(50).fill(202));
      expect(responses.filter((response) => response.body.duplicate === false)).toHaveLength(1);
      expect(await countEvents()).toBe(1);
    });

    it('accepts an event without simulate and a numeric orderId', async () => {
      const eventId = uniqueEventId('plain');
      await post({ eventId, type: 'order.created', data: { orderId: 1001 } }).expect(202);
      expect((await eventRow(db.pool, eventId)).status).toBe('pending');
    });

    it.each([
      ['no eventId', { type: 'order.created', data: { orderId: 'ORD-1' } }],
      ['blank eventId', { eventId: '  ', type: 'order.created', data: { orderId: 'ORD-1' } }],
      ['no type', { eventId: 'evt-x', data: { orderId: 'ORD-1' } }],
      ['no data', { eventId: 'evt-x', type: 'order.created' }],
      ['no orderId', { eventId: 'evt-x', type: 'order.created', data: {} }],
      ['an array body', [1, 2, 3]],
    ])('rejects %s with 400 and stores nothing', async (_name, body) => {
      const response = await post(body).expect(400);
      expect(response.body.errors.length).toBeGreaterThan(0);
      expect(await countEvents()).toBe(0);
    });

    it.each([
      ['an unknown simulate value', 'explode'],
      ['a negative count', 'fail_then_succeed:-1'],
      ['a non-string simulate', 42],
    ])('stores an event with %s instead of refusing it (the worker fails it later)', async (_name, simulate) => {
      const eventId = uniqueEventId('odd-simulate');
      await post(webhook(eventId, { simulate })).expect(202);
      const row = await eventRow(db.pool, eventId);
      expect(row.status).toBe('pending');
      expect(row.payload.data.simulate).toEqual(simulate);
    });

    it.each([
      ['an escaped NUL character', 'bad \u0000 byte'],
      ['a lone UTF-16 surrogate', 'bad \ud800 surrogate'],
    ])('rejects a payload with %s, which PostgreSQL cannot store, with 400 rather than 500', async (_name, note) => {
      await post(webhook(uniqueEventId('unstorable'), { note })).expect(400);
      expect(await countEvents()).toBe(0);
    });

    it('treats a malformed re-delivery of a known event as a duplicate, not an error', async () => {
      const eventId = uniqueEventId('malformed-redelivery');
      await post(webhook(eventId)).expect(202);

      const response = await post({ eventId, data: 'garbage' }).expect(202);

      expect(response.body).toEqual({ eventId, duplicate: true });
      expect((await eventRow(db.pool, eventId)).payload.data.orderId).toBe('ORD-1001');
    });
  });

  describe('operations endpoints', () => {
    it('lists events with their state, attempt history, error and business row', async () => {
      const failing = uniqueEventId('ops-failing');
      const fine = uniqueEventId('ops-fine');
      await post(webhook(failing, { simulate: 'always_fail' })).expect(202);
      await post(webhook(fine)).expect(202);
      const worker = createWorker(db, 'worker-a', { maxAttempts: 2 });
      workers.push(worker);
      worker.start();
      await waitForStatus(db.pool, failing, 'failed');
      await waitForStatus(db.pool, fine, 'succeeded');

      const list = await request(app.getHttpServer()).get('/events').expect(200);
      const byId = Object.fromEntries(list.body.events.map((event: { eventId: string }) => [event.eventId, event]));

      expect(byId[failing]).toMatchObject({ status: 'failed', attempts: 2, processedOrder: null });
      expect(byId[failing].lastError).toMatch(/Simulated failure on attempt 2/);
      expect(byId[failing].history.map((a: { result: string }) => a.result)).toEqual(['failed', 'failed']);
      expect(byId[failing].history[0]).toMatchObject({ attemptNumber: 1, workerId: 'worker-a' });
      expect(byId[failing].history[0].finishedAt).not.toBeNull();

      expect(byId[fine]).toMatchObject({ status: 'succeeded', attempts: 1, lastError: null });
      expect(byId[fine].processedOrder.orderId).toBe('ORD-1001');

      const onlyFailed = await request(app.getHttpServer()).get('/events?status=failed').expect(200);
      expect(onlyFailed.body.events.map((event: { eventId: string }) => event.eventId)).toEqual([failing]);

      const stats = await request(app.getHttpServer()).get('/events/stats').expect(200);
      expect(stats.body).toMatchObject({
        events: { pending: 0, processing: 0, succeeded: 1, failed: 1, total: 2 },
        processedOrders: 1,
      });
    });

    it('retries a failed event on request and refuses anything else', async () => {
      const eventId = uniqueEventId('retry-endpoint');
      await post(webhook(eventId, { simulate: 'fail_then_succeed:1' })).expect(202);
      const worker = createWorker(db, 'worker-a', { maxAttempts: 1 });
      workers.push(worker);
      worker.start();
      await waitForStatus(db.pool, eventId, 'failed');

      await request(app.getHttpServer()).post(`/events/${eventId}/retry`).expect(202);
      const row = await waitForStatus(db.pool, eventId, 'succeeded');
      expect(row.attempts).toBe(2);

      await request(app.getHttpServer()).post(`/events/${eventId}/retry`).expect(409);
      await request(app.getHttpServer()).post('/events/unknown-event/retry').expect(404);
      await request(app.getHttpServer()).get('/events/unknown-event').expect(404);
    });

    it('reports healthy while the database answers', async () => {
      await request(app.getHttpServer()).get('/health').expect(200, { status: 'ok' });
    });
  });
});
