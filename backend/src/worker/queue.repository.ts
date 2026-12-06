import { Inject, Injectable } from '@nestjs/common';
import { Pool } from 'pg';
import { PG_POOL } from '../database/database.module';
import { NextStep } from './retry-policy';

/** An event this worker has claimed: the right to run one specific attempt. */
export interface ClaimedEvent {
  /** Internal row id of the event. */
  id: string;
  eventId: string;
  payload: unknown;
  /**
   * Lifetime attempt number of this claim. It is also the fencing token: the
   * result of this attempt is only accepted while the event still shows this
   * exact number, i.e. while nobody has taken the event over.
   */
  attempt: number;
  /** Failed attempts already charged to the current retry budget, before this one. */
  budgetUsed: number;
}

export interface ReapedLease {
  id: string;
  eventId: string;
  attempt: number;
  /** The worker that stopped heartbeating. */
  workerId: string;
}

/** Thrown when an attempt tries to record its result after its lease was taken back. */
export class LeaseLostError extends Error {
  constructor(claim: Pick<ClaimedEvent, 'eventId' | 'attempt'>) {
    super(`Attempt ${claim.attempt} of ${claim.eventId} no longer holds the lease`);
    this.name = 'LeaseLostError';
  }
}

/** Identifies one claim. A worker can briefly hold two claims on the same event (a stale one and a new one). */
export const claimKey = (claim: Pick<ClaimedEvent, 'id' | 'attempt'>): string => `${claim.id}#${claim.attempt}`;

/**
 * The queue operations the workers coordinate through.
 *
 * Every state change of an event is exactly ONE SQL statement. A statement is
 * atomic by itself, so there is never a transaction left open between two
 * round trips: a worker that is killed or frozen at any instant has either
 * made a change completely or not at all, and holds no lock while it is gone.
 *
 * Each statement that reports on an attempt starts from a fenced update,
 * `WHERE id = ? AND status = 'processing' AND attempts = ?`, and the other
 * writes in that statement read their rows FROM its result. If the attempt is
 * no longer the current one the update matches nothing, and so nothing else
 * in the statement is written either.
 *
 * All comparisons of time use the database clock (now()), so the workers' own
 * clocks do not need to agree.
 */
@Injectable()
export class QueueRepository {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  /**
   * Claims up to `limit` due events for `workerId` and opens an attempt record
   * for each.
   *
   * FOR UPDATE SKIP LOCKED is what keeps two workers off the same event: a
   * worker locks the rows it selects, and any other worker running the same
   * query at that moment skips locked rows instead of waiting for them. Once
   * the first worker's statement commits, the rows are 'processing' and no
   * longer match.
   */
  async claim(workerId: string, limit: number, leaseMs: number): Promise<ClaimedEvent[]> {
    const { rows } = await this.pool.query<{
      id: string;
      event_id: string;
      payload: unknown;
      attempts: number;
      budget_used: number;
    }>(
      `WITH due AS (
         SELECT id
           FROM webhook_events
          WHERE status = 'pending' AND next_attempt_at <= now()
          ORDER BY next_attempt_at, id
          LIMIT $2
          FOR UPDATE SKIP LOCKED
       ),
       claimed AS (
         UPDATE webhook_events e
            SET status           = 'processing',
                attempts         = e.attempts + 1,
                locked_by        = $1,
                lease_expires_at = now() + ($3::double precision * interval '1 millisecond')
           FROM due
          WHERE e.id = due.id
          RETURNING e.id, e.event_id, e.payload, e.attempts, e.budget_used
       ),
       started AS (
         INSERT INTO processing_attempts (event_id, attempt_number, worker_id)
         SELECT event_id, attempts, $1 FROM claimed
       )
       SELECT id, event_id, payload, attempts, budget_used FROM claimed`,
      [workerId, limit, leaseMs],
    );
    return rows.map((row) => ({
      id: row.id,
      eventId: row.event_id,
      payload: row.payload,
      attempt: row.attempts,
      budgetUsed: row.budget_used,
    }));
  }

  /**
   * Heartbeat: pushes the lease deadline of every given claim further out.
   * Returns the keys (see {@link claimKey}) of the claims that are still held.
   * A claim missing from the result has been taken back and must be abandoned.
   */
  async extendLeases(claims: ClaimedEvent[], leaseMs: number): Promise<Set<string>> {
    if (claims.length === 0) return new Set();
    const { rows } = await this.pool.query<{ id: string; attempts: number }>(
      `UPDATE webhook_events e
          SET lease_expires_at = now() + ($3::double precision * interval '1 millisecond')
         FROM unnest($1::bigint[], $2::int[]) AS mine (id, attempt)
        WHERE e.id = mine.id AND e.attempts = mine.attempt AND e.status = 'processing'
        RETURNING e.id, e.attempts`,
      [claims.map((claim) => claim.id), claims.map((claim) => claim.attempt), leaseMs],
    );
    return new Set(rows.map((row) => claimKey({ id: row.id, attempt: row.attempts })));
  }

  /**
   * Records a successful attempt: the event's final state, the business row
   * and the attempt record, in one statement.
   *
   * Because they are one statement there is no moment at which the business
   * row exists but the event is not marked succeeded. A worker that dies
   * around this call has either done all three writes or none.
   *
   * `done` is the fence. The business insert selects FROM done, so an attempt
   * that lost its lease inserts nothing. ON CONFLICT makes that insert
   * idempotent on event_id as a second line of defence.
   *
   * @throws LeaseLostError if the event was taken over by someone else.
   */
  async completeSuccess(claim: ClaimedEvent, orderId: string): Promise<void> {
    const { rows } = await this.pool.query<{ recorded: number }>(
      `WITH done AS (
         UPDATE webhook_events
            SET status = 'succeeded', locked_by = NULL, lease_expires_at = NULL, last_error = NULL
          WHERE id = $1 AND status = 'processing' AND attempts = $2
          RETURNING event_id
       ),
       business_row AS (
         INSERT INTO processed_orders (order_id, event_id)
         SELECT $3::text, event_id FROM done
         ON CONFLICT (event_id) DO NOTHING
       ),
       attempt AS (
         UPDATE processing_attempts a
            SET result = 'succeeded', finished_at = now()
           FROM done
          WHERE a.event_id = done.event_id AND a.attempt_number = $2
       )
       SELECT count(*)::int AS recorded FROM done`,
      [claim.id, claim.attempt, orderId],
    );
    if (rows[0].recorded === 0) throw new LeaseLostError(claim);
  }

  /**
   * Records a failed attempt: charges it to the retry budget and either
   * schedules the retry (`pending`, with its backoff delay) or, when the
   * budget is spent, marks the event permanently `failed`.
   *
   * @throws LeaseLostError if the event was taken over by someone else.
   */
  async completeFailure(claim: ClaimedEvent, error: string, next: NextStep): Promise<void> {
    const { rows } = await this.pool.query<{ recorded: number }>(
      `WITH released AS (
         UPDATE webhook_events
            SET status           = $3,
                budget_used      = budget_used + 1,
                next_attempt_at  = now() + ($4::double precision * interval '1 millisecond'),
                locked_by        = NULL,
                lease_expires_at = NULL,
                last_error       = $5
          WHERE id = $1 AND status = 'processing' AND attempts = $2
          RETURNING event_id
       ),
       attempt AS (
         UPDATE processing_attempts a
            SET result = 'failed', finished_at = now(), error = $5
           FROM released
          WHERE a.event_id = released.event_id AND a.attempt_number = $2
       )
       SELECT count(*)::int AS recorded FROM released`,
      [
        claim.id,
        claim.attempt,
        next.kind === 'retry' ? 'pending' : 'failed',
        next.kind === 'retry' ? next.delayMs : 0,
        error,
      ],
    );
    if (rows[0].recorded === 0) throw new LeaseLostError(claim);
  }

  /**
   * Crash recovery. Finds events still marked 'processing' whose lease has run
   * out (their worker died or stalled), closes the abandoned attempt as
   * 'lease_expired' and puts the event straight back in the queue.
   *
   * The lost attempt is not charged to the retry budget and gets no backoff:
   * the event did not fail, its worker did, and the lease timeout has already
   * been waited out. The cost of that choice is that nothing caps how often an
   * event may be recovered, so an event that reliably killed its worker would
   * be retried for as long as it kept doing so. Nothing here can do that (the
   * handler is simulated), and a separate stall budget is the proper fix.
   *
   * Safe to run from every worker at once: SKIP LOCKED gives each expired
   * event to one reaper, and a worker that is recording its result at this
   * very moment holds the row lock, so its event is skipped, not stolen.
   */
  async reapExpiredLeases(batchSize = 100): Promise<ReapedLease[]> {
    const { rows } = await this.pool.query<{ id: string; event_id: string; attempts: number; locked_by: string }>(
      `WITH expired AS (
         SELECT id, event_id, attempts, locked_by
           FROM webhook_events
          WHERE status = 'processing' AND lease_expires_at <= now()
          ORDER BY lease_expires_at
          LIMIT $1
          FOR UPDATE SKIP LOCKED
       ),
       requeued AS (
         UPDATE webhook_events e
            SET status           = 'pending',
                next_attempt_at  = now(),
                locked_by        = NULL,
                lease_expires_at = NULL,
                last_error       = 'Lease expired: worker ' || expired.locked_by ||
                                   ' stopped heartbeating during attempt ' || expired.attempts
           FROM expired
          WHERE e.id = expired.id
       ),
       closed AS (
         UPDATE processing_attempts a
            SET result      = 'lease_expired',
                finished_at = now(),
                error       = 'Worker ' || expired.locked_by ||
                              ' stopped heartbeating (crashed or stalled); the event was put back in the queue'
           FROM expired
          WHERE a.event_id = expired.event_id AND a.attempt_number = expired.attempts
       )
       SELECT id, event_id, attempts, locked_by FROM expired`,
      [batchSize],
    );
    return rows.map((row) => ({ id: row.id, eventId: row.event_id, attempt: row.attempts, workerId: row.locked_by }));
  }

  /**
   * Clean shutdown: hands the given claims straight back to the queue so
   * another worker can pick them up without waiting for the lease to expire.
   * Fenced like every other write, so a claim that was already taken over or
   * completed is simply not touched. Returns the eventIds actually released.
   */
  async releaseClaims(claims: ClaimedEvent[], reason: string): Promise<string[]> {
    if (claims.length === 0) return [];
    const { rows } = await this.pool.query<{ event_id: string }>(
      `WITH released AS (
         UPDATE webhook_events e
            SET status = 'pending', next_attempt_at = now(), locked_by = NULL, lease_expires_at = NULL
           FROM unnest($1::bigint[], $2::int[]) AS mine (id, attempt)
          WHERE e.id = mine.id AND e.attempts = mine.attempt AND e.status = 'processing'
          RETURNING e.event_id, e.attempts
       ),
       closed AS (
         UPDATE processing_attempts a
            SET result = 'released', finished_at = now(), error = $3
           FROM released
          WHERE a.event_id = released.event_id AND a.attempt_number = released.attempts
       )
       SELECT event_id FROM released`,
      [claims.map((claim) => claim.id), claims.map((claim) => claim.attempt), reason],
    );
    return rows.map((row) => row.event_id);
  }

  /**
   * What the attempt record says about one claim. Used after a write whose
   * answer never arrived: if the write did commit, the attempt already shows
   * its result, and a retry of the write is (correctly) refused by the fence.
   */
  async attemptResult(claim: ClaimedEvent): Promise<string | null> {
    const { rows } = await this.pool.query<{ result: string }>(
      'SELECT result FROM processing_attempts WHERE event_id = $1 AND attempt_number = $2',
      [claim.eventId, claim.attempt],
    );
    return rows[0]?.result ?? null;
  }
}
