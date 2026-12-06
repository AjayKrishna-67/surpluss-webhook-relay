/**
 * Server-side client for the NestJS API. Only ever called from server
 * components and server actions, so the browser never needs to reach the API
 * and the API needs no CORS configuration.
 */
const API_URL = process.env.API_URL ?? 'http://localhost:4000';

export const EVENT_STATUSES = ['pending', 'processing', 'succeeded', 'failed'] as const;
export type EventStatus = (typeof EVENT_STATUSES)[number];
export type AttemptResult = 'running' | 'succeeded' | 'failed' | 'lease_expired' | 'released';

export interface Attempt {
  attemptNumber: number;
  workerId: string;
  startedAt: string;
  finishedAt: string | null;
  result: AttemptResult;
  error: string | null;
}

export interface WebhookEvent {
  id: string;
  eventId: string;
  type: string;
  status: EventStatus;
  attempts: number;
  /** Failed attempts charged to the current retry budget. */
  budgetUsed: number;
  manualRetries: number;
  nextAttemptAt: string;
  lockedBy: string | null;
  leaseExpiresAt: string | null;
  lastError: string | null;
  receivedAt: string;
  payload: unknown;
  processedOrder: { orderId: string; processedAt: string } | null;
  history: Attempt[];
}

export interface Stats {
  events: Record<EventStatus, number> & { total: number };
  processedOrders: number;
  maxAttempts: number;
}

export interface EventPage {
  events: WebhookEvent[];
  nextCursor: string | null;
}

async function get<T>(path: string): Promise<T> {
  const response = await fetch(`${API_URL}${path}`, { cache: 'no-store' });
  if (!response.ok) throw new Error(`API answered ${response.status} for GET ${path}`);
  return (await response.json()) as T;
}

export function fetchStats(): Promise<Stats> {
  return get<Stats>('/events/stats');
}

export function fetchEvents(filter: { status?: EventStatus; search?: string; before?: string }): Promise<EventPage> {
  const query = new URLSearchParams();
  if (filter.status) query.set('status', filter.status);
  if (filter.search) query.set('search', filter.search);
  if (filter.before) query.set('before', filter.before);
  const suffix = query.size > 0 ? `?${query}` : '';
  return get<EventPage>(`/events${suffix}`);
}

/** Returns the HTTP status: 202 retried, 409 not in a failed state, 404 unknown. */
export async function requestRetry(eventId: string): Promise<number> {
  const response = await fetch(`${API_URL}/events/${encodeURIComponent(eventId)}/retry`, {
    method: 'POST',
    cache: 'no-store',
  });
  return response.status;
}
