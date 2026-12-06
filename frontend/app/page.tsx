import Link from 'next/link';
import { retryEvent } from './actions';
import { AutoRefresh } from './auto-refresh';
import { Attempt, EVENT_STATUSES, EventStatus, fetchEvents, fetchStats, Stats, WebhookEvent } from '@/lib/api';

// Always render on request: this page is a live view of the queue.
export const dynamic = 'force-dynamic';

type SearchParams = { status?: string; search?: string; before?: string };

// The database stores every timestamp in UTC. The operations team is in
// India, so the page shows them in IST (Asia/Kolkata). The zone is given
// explicitly, so the output is the same wherever the server runs.
const IST_TIME = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  fractionalSecondDigits: 3,
  hour12: false,
});
const time = (iso: string): string => IST_TIME.format(new Date(iso));

function duration(attempt: Attempt, now: number): string {
  const end = attempt.finishedAt ? Date.parse(attempt.finishedAt) : now;
  return `${((end - Date.parse(attempt.startedAt)) / 1000).toFixed(1)}s`;
}

/** What is happening to the event right now, in words. */
function stateDetail(event: WebhookEvent, maxAttempts: number, now: number): string {
  if (event.status === 'processing') {
    // The lease counts down between heartbeats; at zero the event is taken back.
    const leaseMs = event.leaseExpiresAt ? Date.parse(event.leaseExpiresAt) - now : 0;
    return `on ${event.lockedBy}, lease ${leaseMs > 0 ? `${(leaseMs / 1000).toFixed(0)}s` : 'expired'}`;
  }
  if (event.status === 'pending' && event.attempts > 0) {
    const waitMs = Date.parse(event.nextAttemptAt) - now;
    return waitMs > 0 ? `retry in ${(waitMs / 1000).toFixed(1)}s` : 'back in the queue';
  }
  if (event.status === 'pending') return 'waiting for a worker';
  if (event.status === 'failed') {
    // An event can fail two ways: it used up its retry budget, or the worker
    // found it unprocessable and gave up at once (attempt 1, budget 1/5).
    return event.budgetUsed >= maxAttempts ? 'retry budget spent' : 'cannot be processed; not retried';
  }
  return '';
}

const RESULT_MARK: Record<Attempt['result'], string> = {
  running: '…',
  succeeded: '✓',
  failed: '✗',
  lease_expired: '☠',
  released: '↩',
};

function Summary({ stats }: { stats: Stats }) {
  const tiles: Array<[string, number, string]> = [
    ['Received', stats.events.total, 'total'],
    ['Pending', stats.events.pending, 'pending'],
    ['Processing', stats.events.processing, 'processing'],
    ['Succeeded', stats.events.succeeded, 'succeeded'],
    ['Failed', stats.events.failed, 'failed'],
    ['processed_orders rows', stats.processedOrders, 'orders'],
  ];
  return (
    <section className="tiles" aria-label="Totals">
      {tiles.map(([label, value, kind]) => (
        <div key={label} className={`tile tile-${kind}`}>
          <div className="tile-value">{value}</div>
          <div className="tile-label">{label}</div>
        </div>
      ))}
    </section>
  );
}

function History({ event, now }: { event: WebhookEvent; now: number }) {
  return (
    <details>
      <summary>
        {event.history.length === 0
          ? 'No attempts yet'
          : `History: ${event.history.map((attempt) => `${RESULT_MARK[attempt.result]} ${attempt.workerId}`).join('  →  ')}`}
      </summary>
      {event.history.length > 0 && (
        <table className="history">
          <thead>
            <tr>
              <th>#</th>
              <th>Worker</th>
              <th>Started (IST)</th>
              <th>Finished (IST)</th>
              <th>Took</th>
              <th>Result</th>
              <th>Error</th>
            </tr>
          </thead>
          <tbody>
            {event.history.map((attempt) => (
              <tr key={attempt.attemptNumber}>
                <td>{attempt.attemptNumber}</td>
                <td>{attempt.workerId}</td>
                <td title={attempt.startedAt}>{time(attempt.startedAt)}</td>
                <td title={attempt.finishedAt ?? ''}>{attempt.finishedAt ? time(attempt.finishedAt) : 'in progress'}</td>
                <td>{duration(attempt, now)}</td>
                <td>
                  <span className={`badge badge-${attempt.result}`}>{attempt.result}</span>
                </td>
                <td className="error">{attempt.error ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="meta">
        {event.processedOrder
          ? `processed_orders: order ${event.processedOrder.orderId} at ${time(event.processedOrder.processedAt)} IST`
          : 'processed_orders: no row'}
      </p>
      <pre>{JSON.stringify(event.payload, null, 2)}</pre>
    </details>
  );
}

function EventRows({ event, maxAttempts, now }: { event: WebhookEvent; maxAttempts: number; now: number }) {
  return (
    <>
      <tr className="event">
        <td className="mono">{event.eventId}</td>
        <td>{event.type}</td>
        <td>
          <span className={`badge badge-${event.status}`}>{event.status}</span>
          <span className="meta"> {stateDetail(event, maxAttempts, now)}</span>
        </td>
        <td
          title={
            `${event.attempts} attempts in total; ${event.budgetUsed} of ${maxAttempts} allowed failures used ` +
            `in the current retry budget (crashes and clean hand-backs are not charged)`
          }
        >
          {event.attempts}
          <span className="meta">
            {' '}
            (failures {event.budgetUsed}/{maxAttempts}
            {event.manualRetries > 0 && `, retried by hand ×${event.manualRetries}`})
          </span>
        </td>
        <td className="error">{event.lastError ?? '—'}</td>
        <td title={event.receivedAt}>{time(event.receivedAt)}</td>
        <td>
          {event.status === 'failed' && (
            <form action={retryEvent}>
              <input type="hidden" name="eventId" value={event.eventId} />
              <button type="submit">Retry</button>
            </form>
          )}
        </td>
      </tr>
      <tr className="event-history">
        <td colSpan={7}>
          <History event={event} now={now} />
        </td>
      </tr>
    </>
  );
}

export default async function OperationsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const params = await searchParams;
  const status = EVENT_STATUSES.includes(params.status as EventStatus) ? (params.status as EventStatus) : undefined;
  const search = params.search?.trim() || undefined;
  const before = params.before && /^\d+$/.test(params.before) ? params.before : undefined;

  let stats: Stats;
  let events: WebhookEvent[];
  let nextCursor: string | null;
  try {
    [stats, { events, nextCursor }] = await Promise.all([fetchStats(), fetchEvents({ status, search, before })]);
  } catch (error) {
    return (
      <main>
        <header>
          <h1>Webhook operations</h1>
          <AutoRefresh intervalMs={2000} />
        </header>
        <p className="banner">Cannot reach the API yet ({(error as Error).message}). Retrying…</p>
      </main>
    );
  }

  const now = Date.now();
  const linkTo = (overrides: SearchParams): string => {
    const query = new URLSearchParams();
    const merged = { status, search, ...overrides };
    for (const [key, value] of Object.entries(merged)) if (value) query.set(key, value);
    return query.size > 0 ? `/?${query}` : '/';
  };

  return (
    <main>
      <header>
        <h1>Webhook operations</h1>
        <AutoRefresh intervalMs={2000} />
      </header>

      <Summary stats={stats} />

      <nav className="filters" aria-label="Filter events">
        <Link href={linkTo({ status: undefined })} className={status ? '' : 'active'}>
          All
        </Link>
        {EVENT_STATUSES.map((value) => (
          <Link key={value} href={linkTo({ status: value })} className={status === value ? 'active' : ''}>
            {value} ({stats.events[value]})
          </Link>
        ))}
        <form action="/" method="get">
          {status && <input type="hidden" name="status" value={status} />}
          <input type="search" name="search" placeholder="Search event id" defaultValue={search ?? ''} />
          <button type="submit">Search</button>
        </form>
      </nav>

      {events.length === 0 ? (
        <p className="banner">No events match. Send one with POST /webhooks.</p>
      ) : (
        <table className="events">
          <thead>
            <tr>
              <th>Event id</th>
              <th>Type</th>
              <th>State</th>
              <th>Attempts</th>
              <th>Last error</th>
              <th>Received (IST)</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {events.map((event) => (
              <EventRows key={event.eventId} event={event} maxAttempts={stats.maxAttempts} now={now} />
            ))}
          </tbody>
        </table>
      )}

      <footer>
        {before && <Link href={linkTo({})}>← Newest</Link>}
        {nextCursor && <Link href={linkTo({ before: nextCursor })}>Older events →</Link>}
        <span className="meta">
          Showing {events.length} event{events.length === 1 ? '' : 's'}, newest first.
        </span>
      </footer>
    </main>
  );
}
