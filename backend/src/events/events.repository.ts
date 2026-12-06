import { Inject, Injectable } from '@nestjs/common';
import { Pool } from 'pg';
import { PG_POOL } from '../database/database.module';
import { AttemptView, EventListFilter, EventStatus, EventView } from './event.types';
import { AcceptedWebhook } from './webhook-payload';

/** One event with its attempt history and business row, read in a single statement. */
const EVENT_VIEW_SQL = `
  SELECT e.id, e.event_id, e.type, e.status, e.attempts, e.budget_used, e.manual_retries, e.next_attempt_at,
         e.locked_by, e.lease_expires_at, e.last_error, e.received_at, e.payload,
         o.order_id, o.processed_at,
         COALESCE((
           SELECT json_agg(json_build_object(
                    'attemptNumber', a.attempt_number,
                    'workerId',      a.worker_id,
                    'startedAt',     a.started_at,
                    'finishedAt',    a.finished_at,
                    'result',        a.result,
                    'error',         a.error
                  ) ORDER BY a.attempt_number)
             FROM processing_attempts a
            WHERE a.event_id = e.event_id
         ), '[]'::json) AS history
    FROM webhook_events e
    LEFT JOIN processed_orders o ON o.event_id = e.event_id`;

interface EventRow {
  id: string;
  event_id: string;
  type: string;
  status: EventStatus;
  attempts: number;
  budget_used: number;
  manual_retries: number;
  next_attempt_at: Date;
  locked_by: string | null;
  lease_expires_at: Date | null;
  last_error: string | null;
  received_at: Date;
  payload: unknown;
  order_id: string | null;
  processed_at: Date | null;
  history: AttemptView[];
}

function toView(row: EventRow): EventView {
  return {
    id: row.id,
    eventId: row.event_id,
    type: row.type,
    status: row.status,
    attempts: row.attempts,
    budgetUsed: row.budget_used,
    manualRetries: row.manual_retries,
    nextAttemptAt: row.next_attempt_at.toISOString(),
    lockedBy: row.locked_by,
    leaseExpiresAt: row.lease_expires_at?.toISOString() ?? null,
    lastError: row.last_error,
    receivedAt: row.received_at.toISOString(),
    payload: row.payload,
    processedOrder:
      row.order_id !== null && row.processed_at !== null
        ? { orderId: row.order_id, processedAt: row.processed_at.toISOString() }
        : null,
    // Timestamps inside json_agg arrive as PostgreSQL-formatted strings;
    // normalise them to the same ISO form as the columns above.
    history: row.history.map((attempt) => ({
      ...attempt,
      startedAt: new Date(attempt.startedAt).toISOString(),
      finishedAt: attempt.finishedAt === null ? null : new Date(attempt.finishedAt).toISOString(),
    })),
  };
}

/** Everything the HTTP API reads or writes. The workers use QueueRepository instead. */
@Injectable()
export class EventsRepository {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  /**
   * Stores the event unless one with the same eventId already exists.
   * Returns true when this call stored it.
   *
   * The UNIQUE constraint on event_id is what makes this safe when the same
   * event arrives on many connections at once: PostgreSQL lets exactly one
   * insert win, and the others wait for it to commit and then do nothing. By
   * the time any of them returns, the winning row is durable.
   */
  async insertIfNew(webhook: AcceptedWebhook): Promise<boolean> {
    const result = await this.pool.query(
      `INSERT INTO webhook_events (event_id, type, payload)
       VALUES ($1, $2, $3::jsonb)
       ON CONFLICT (event_id) DO NOTHING
       RETURNING id`,
      [webhook.eventId, webhook.type, JSON.stringify(webhook.payload)],
    );
    return result.rowCount === 1;
  }

  async exists(eventId: string): Promise<boolean> {
    const result = await this.pool.query('SELECT 1 FROM webhook_events WHERE event_id = $1', [eventId]);
    return result.rowCount === 1;
  }

  /** Whether the stored payload equals `payload` (jsonb equality ignores key order and whitespace). */
  async storedPayloadEquals(eventId: string, payload: unknown): Promise<boolean> {
    const result = await this.pool.query<{ same: boolean }>(
      'SELECT payload = $2::jsonb AS same FROM webhook_events WHERE event_id = $1',
      [eventId, JSON.stringify(payload)],
    );
    return result.rows[0]?.same ?? false;
  }

  async list(filter: EventListFilter): Promise<EventView[]> {
    const { rows } = await this.pool.query<EventRow>(
      `${EVENT_VIEW_SQL}
        WHERE ($1::text   IS NULL OR e.status = $1)
          AND ($2::bigint IS NULL OR e.id < $2)
          AND ($3::text   IS NULL OR position(lower($3) IN lower(e.event_id)) > 0)
        ORDER BY e.id DESC
        LIMIT $4`,
      [filter.status ?? null, filter.before ?? null, filter.search ?? null, filter.limit],
    );
    return rows.map(toView);
  }

  async findOne(eventId: string): Promise<EventView | null> {
    const { rows } = await this.pool.query<EventRow>(`${EVENT_VIEW_SQL} WHERE e.event_id = $1`, [eventId]);
    return rows[0] ? toView(rows[0]) : null;
  }

  async countByStatus(): Promise<Record<EventStatus, number>> {
    const { rows } = await this.pool.query<{ status: EventStatus; count: number }>(
      'SELECT status, count(*)::int AS count FROM webhook_events GROUP BY status',
    );
    const counts: Record<EventStatus, number> = { pending: 0, processing: 0, succeeded: 0, failed: 0 };
    for (const row of rows) counts[row.status] = row.count;
    return counts;
  }

  async countProcessedOrders(): Promise<number> {
    const { rows } = await this.pool.query<{ count: number }>('SELECT count(*)::int AS count FROM processed_orders');
    return rows[0].count;
  }

  /**
   * Manual retry: gives a permanently failed event a fresh retry budget and
   * makes it claimable now. `attempts` is deliberately left alone, so attempt
   * numbers carry on from where they stopped.
   *
   * The status check is part of the UPDATE itself, so two people pressing
   * "retry" at once cannot both succeed and cannot disturb an event that a
   * worker is processing.
   */
  async retryFailed(eventId: string): Promise<'retried' | 'not_found' | 'not_failed'> {
    const result = await this.pool.query(
      `UPDATE webhook_events
          SET status = 'pending', budget_used = 0, manual_retries = manual_retries + 1, next_attempt_at = now()
        WHERE event_id = $1 AND status = 'failed'`,
      [eventId],
    );
    if (result.rowCount === 1) return 'retried';
    return (await this.exists(eventId)) ? 'not_failed' : 'not_found';
  }

  async ping(): Promise<void> {
    await this.pool.query('SELECT 1');
  }
}
