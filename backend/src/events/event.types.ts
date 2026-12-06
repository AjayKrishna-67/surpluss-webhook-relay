export const EVENT_STATUSES = ['pending', 'processing', 'succeeded', 'failed'] as const;
/**
 * pending    - waiting for a worker (new, or waiting out a retry backoff)
 * processing - claimed by a worker that holds an unexpired lease
 * succeeded  - terminal: the business row exists
 * failed     - terminal until someone retries it manually: the retry budget
 *              was used up, or the event cannot be processed at all
 */
export type EventStatus = (typeof EVENT_STATUSES)[number];

/**
 * running       - the attempt is in progress
 * succeeded     - the attempt committed the business row
 * failed        - processing threw an error (charged to the retry budget)
 * lease_expired - the worker stopped heartbeating (crashed or stalled) and the
 *                 event was taken back (not charged)
 * released      - the worker was shut down cleanly and handed the event back
 *                 (not charged)
 */
export type AttemptResult = 'running' | 'succeeded' | 'failed' | 'lease_expired' | 'released';

export interface AttemptView {
  attemptNumber: number;
  workerId: string;
  startedAt: string;
  finishedAt: string | null;
  result: AttemptResult;
  error: string | null;
}

export interface EventView {
  /** Internal sequence number; used as the pagination cursor. */
  id: string;
  eventId: string;
  type: string;
  status: EventStatus;
  /** Lifetime number of attempts. */
  attempts: number;
  /** Failed attempts charged to the current retry budget. */
  budgetUsed: number;
  /** How many times an operator has given the event a fresh budget. */
  manualRetries: number;
  nextAttemptAt: string;
  lockedBy: string | null;
  leaseExpiresAt: string | null;
  lastError: string | null;
  receivedAt: string;
  payload: unknown;
  /** The business row, present exactly when the event succeeded. */
  processedOrder: { orderId: string; processedAt: string } | null;
  history: AttemptView[];
}

export interface EventListFilter {
  status?: EventStatus;
  /** Case-insensitive substring of the eventId. */
  search?: string;
  /** Return events older than this internal id. */
  before?: string;
  limit: number;
}

export interface QueueStats {
  events: Record<EventStatus, number> & { total: number };
  processedOrders: number;
  maxAttempts: number;
}
