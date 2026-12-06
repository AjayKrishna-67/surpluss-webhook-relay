import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { AppConfig } from '../../src/config/app-config';
import { runMigrations } from '../../src/database/migrator';
import { EventStatus } from '../../src/events/event.types';
import { OrderProcessor } from '../../src/worker/order-processor';
import { QueueRepository } from '../../src/worker/queue.repository';
import { WorkerService } from '../../src/worker/worker.service';

export interface TestDatabase {
  pool: Pool;
  url: string;
  drop(): Promise<void>;
}

function adminUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error(
      'Integration tests need a PostgreSQL server. Set DATABASE_URL to a role that may create databases, ' +
        'or run them with: docker compose run --rm tests',
    );
  }
  return url;
}

/**
 * Creates a brand-new database with the real schema, so each test file runs
 * against PostgreSQL itself (the locking behaviour under test cannot be faked)
 * without sharing state with other files or with a running stack.
 */
export async function createTestDatabase(): Promise<TestDatabase> {
  const name = `test_${randomUUID().replace(/-/g, '')}`;
  const admin = new Pool({ connectionString: adminUrl(), max: 1 });
  try {
    await admin.query(`CREATE DATABASE ${name}`);
  } finally {
    await admin.end();
  }

  const url = new URL(adminUrl());
  url.pathname = `/${name}`;
  const pool = new Pool({ connectionString: url.toString(), max: 30 });
  await runMigrations(pool);

  return {
    pool,
    url: url.toString(),
    async drop() {
      await pool.end();
      const cleaner = new Pool({ connectionString: adminUrl(), max: 1 });
      try {
        await cleaner.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      } finally {
        await cleaner.end();
      }
    },
  };
}

/** Production timings shrunk so that leases, heartbeats and backoff play out in milliseconds. */
export function testConfig(databaseUrl: string, overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    port: 0,
    databaseUrl,
    dbPoolMax: 10,
    workerId: 'test-worker',
    workerConcurrency: 4,
    claimBatchSize: 1,
    maxAttempts: 3,
    leaseMs: 400,
    heartbeatMs: 100,
    pollIntervalMs: 20,
    reapIntervalMs: 40,
    backoffBaseMs: 40,
    backoffMaxMs: 200,
    ...overrides,
  };
}

/** A real WorkerService wired by hand to the test database. Not started. */
export function createWorker(
  db: TestDatabase,
  workerId: string,
  overrides: Partial<AppConfig> = {},
  queue: QueueRepository = new QueueRepository(db.pool),
): WorkerService {
  const config = testConfig(db.url, { workerId, ...overrides });
  return new WorkerService(config, queue, new OrderProcessor());
}

/** Empties every table, so tests in one file cannot see each other's events. */
export async function resetTables(pool: Pool): Promise<void> {
  await pool.query('TRUNCATE processing_attempts, processed_orders, webhook_events RESTART IDENTITY');
}

let eventCounter = 0;
export const uniqueEventId = (label: string): string => `${label}-${++eventCounter}-${randomUUID().slice(0, 8)}`;

/** Stores an event directly, as the API would after validating it. */
export async function storeEvent(pool: Pool, eventId: string, simulate?: string): Promise<void> {
  const payload = { eventId, type: 'order.created', data: { orderId: `ORD-${eventId}`, simulate } };
  await pool.query('INSERT INTO webhook_events (event_id, type, payload) VALUES ($1, $2, $3::jsonb)', [
    eventId,
    payload.type,
    JSON.stringify(payload),
  ]);
}

export interface EventRow {
  status: EventStatus;
  attempts: number;
  budget_used: number;
  manual_retries: number;
  locked_by: string | null;
  lease_expires_at: Date | null;
  last_error: string | null;
  payload: { data: { orderId: string; simulate?: unknown } };
}

export async function eventRow(pool: Pool, eventId: string): Promise<EventRow> {
  const { rows } = await pool.query<EventRow>(
    `SELECT status, attempts, budget_used, manual_retries, locked_by, lease_expires_at, last_error, payload
       FROM webhook_events WHERE event_id = $1`,
    [eventId],
  );
  if (!rows[0]) throw new Error(`event ${eventId} not found`);
  return rows[0];
}

export interface AttemptRow {
  attempt_number: number;
  worker_id: string;
  result: string;
  error: string | null;
  started_at: Date;
  finished_at: Date | null;
}

export async function attemptRows(pool: Pool, eventId: string): Promise<AttemptRow[]> {
  const { rows } = await pool.query<AttemptRow>(
    `SELECT attempt_number, worker_id, result, error, started_at, finished_at
       FROM processing_attempts WHERE event_id = $1 ORDER BY attempt_number`,
    [eventId],
  );
  return rows;
}

/** Number of rows in processed_orders for the event: the figure duplicate protection is judged by. */
export async function processedOrderCount(pool: Pool, eventId: string): Promise<number> {
  const { rows } = await pool.query<{ count: number }>(
    'SELECT count(*)::int AS count FROM processed_orders WHERE event_id = $1',
    [eventId],
  );
  return rows[0].count;
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls until `check` returns a value other than undefined/false, or fails after `timeoutMs`. */
export async function waitFor<T>(
  check: () => Promise<T | undefined | false>,
  timeoutMs = 10_000,
  what = 'condition',
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`Timed out after ${timeoutMs}ms waiting for ${what}`);
    await sleep(15);
  }
}

export function waitForStatus(pool: Pool, eventId: string, status: EventStatus, timeoutMs = 10_000): Promise<EventRow> {
  return waitFor(
    async () => {
      const row = await eventRow(pool, eventId);
      return row.status === status ? row : undefined;
    },
    timeoutMs,
    `${eventId} to become ${status}`,
  );
}
