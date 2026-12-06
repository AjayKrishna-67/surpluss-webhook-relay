/* eslint-disable no-console */
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Pool } from 'pg';
import { EventView, QueueStats } from '../events/event.types';

/**
 * Reproduces the demonstration scenarios against a running stack.
 *
 *   docker compose run --rm demo <scenario>
 *
 * It talks to the API over HTTP like any webhook sender would, and reads
 * processed_orders straight from PostgreSQL so the row counts it prints are
 * the table itself, not the API's opinion of it.
 */
const API_URL = process.env.API_URL ?? 'http://localhost:4000';
const COMPOSE_PROJECT = process.env.COMPOSE_PROJECT_NAME ?? 'webhook-relay';
const db = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });

const TERMINAL = new Set(['succeeded', 'failed']);
const newEventId = (label: string): string => `${label}-${randomUUID().slice(0, 8)}`;
const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)}s`;

// ---------------------------------------------------------------- helpers --

/** POSTs one webhook. `simulate` is sent as given; undefined leaves the field out. */
async function send(eventId: string, simulate?: unknown, orderId = `ORD-${eventId}`): Promise<{ status: number; ms: number }> {
  const startedAt = performance.now();
  const response = await fetch(`${API_URL}/webhooks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ eventId, type: 'order.created', data: { orderId, simulate } }),
  });
  await response.arrayBuffer();
  return { status: response.status, ms: performance.now() - startedAt };
}

async function getEvent(eventId: string): Promise<EventView> {
  const response = await fetch(`${API_URL}/events/${encodeURIComponent(eventId)}`);
  if (!response.ok) throw new Error(`GET /events/${eventId} returned ${response.status}`);
  return (await response.json()) as EventView;
}

async function getStats(): Promise<QueueStats> {
  const response = await fetch(`${API_URL}/events/stats`);
  if (!response.ok) throw new Error(`GET /events/stats returned ${response.status}`);
  return (await response.json()) as QueueStats;
}

/** Follows one event and prints a line each time something about it changes. */
async function follow(eventId: string, until: (event: EventView) => boolean, timeoutMs = 300_000): Promise<EventView> {
  const startedAt = Date.now();
  let lastLine = '';
  for (;;) {
    const event = await getEvent(eventId);
    const running = event.history.find((attempt) => attempt.result === 'running');
    const line =
      `${event.status.padEnd(10)} attempts=${event.attempts}` +
      (running ? `  running on ${running.workerId}` : '') +
      (event.status === 'pending' && event.attempts > 0
        ? Date.parse(event.nextAttemptAt) > Date.now()
          ? '  waiting for retry'
          : '  back in the queue'
        : '') +
      (event.lastError ? `  last error: ${event.lastError}` : '');
    if (line !== lastLine) {
      console.log(`  [+${seconds(Date.now() - startedAt).padStart(6)}] ${line}`);
      lastLine = line;
    }
    if (until(event)) return event;
    if (Date.now() - startedAt > timeoutMs) throw new Error(`Timed out following ${eventId}`);
    await sleep(250);
  }
}

const untilTerminal = (event: EventView): boolean => TERMINAL.has(event.status);

function printHistory(event: EventView): void {
  console.table(
    event.history.map((attempt) => ({
      attempt: attempt.attemptNumber,
      worker: attempt.workerId,
      started: attempt.startedAt.slice(11, 23),
      finished: attempt.finishedAt?.slice(11, 23) ?? '(running)',
      result: attempt.result,
      error: attempt.error ?? '',
    })),
  );
}

async function printProcessedOrders(eventIds: string[]): Promise<number> {
  const { rows } = await db.query(
    'SELECT order_id, event_id, processed_at FROM processed_orders WHERE event_id = ANY($1::text[]) ORDER BY processed_at',
    [eventIds],
  );
  console.log(`processed_orders rows for ${eventIds.length === 1 ? eventIds[0] : `these ${eventIds.length} events`}: ${rows.length}`);
  if (rows.length > 0 && rows.length <= 12) console.table(rows);
  return rows.length;
}

function check(condition: boolean, message: string): void {
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${message}`);
  if (!condition) process.exitCode = 1;
}

// -------------------------------------------------------------- scenarios --

async function duplicate(): Promise<void> {
  const eventId = newEventId('dup');
  console.log(`Sending ${eventId} 25 times at the same moment, each with a different orderId...`);
  const burst = await Promise.all(Array.from({ length: 25 }, (_, i) => send(eventId, 'ok', `ORD-copy-${i}`)));
  console.log(`Then 5 more times one after another, after it has been processed...`);
  await follow(eventId, untilTerminal);
  const late = [];
  for (let i = 0; i < 5; i++) late.push(await send(eventId, 'always_fail', 'ORD-late'));

  const statuses = [...burst, ...late].map((response) => response.status);
  check(statuses.every((status) => status === 202), `all ${statuses.length} deliveries were answered 202 Accepted`);
  const event = await getEvent(eventId);
  console.log(`Stored payload kept from the first delivery: orderId=${(event.payload as { data: { orderId: string } }).data.orderId}`);
  printHistory(event);
  check((await printProcessedOrders([eventId])) === 1, 'exactly one row in processed_orders');
  check(event.history.length === 1, 'the event was processed by exactly one attempt');
}

async function temporary(): Promise<void> {
  const { maxAttempts } = await getStats();
  // One failure fewer than the budget allows, so the retry always gets through
  // however low MAX_ATTEMPTS is set.
  const failures = Math.max(1, maxAttempts - 1);
  const eventId = newEventId('temp');
  console.log(
    `Sending ${eventId} with simulate=fail_then_succeed:${failures} ` +
      `(fails attempts 1..${failures}, succeeds on ${failures + 1}; budget is ${maxAttempts})...`,
  );
  await send(eventId, `fail_then_succeed:${failures}`);
  const event = await follow(eventId, untilTerminal);
  printHistory(event);
  check(
    event.status === 'succeeded' && event.attempts === failures + 1,
    `failed ${failures} time(s), then succeeded on attempt ${failures + 1}`,
  );
  check((await printProcessedOrders([eventId])) === 1, 'exactly one row in processed_orders');
}

async function permanent(): Promise<void> {
  const { maxAttempts } = await getStats();
  const eventId = newEventId('perm');
  console.log(`Sending ${eventId} with simulate=always_fail (MAX_ATTEMPTS=${maxAttempts})...`);
  await send(eventId, 'always_fail');
  await follow(eventId, untilTerminal);
  console.log('Waiting 10 more seconds to show that nothing retries it again...');
  await sleep(10_000);
  const event = await getEvent(eventId);
  printHistory(event);
  check(event.status === 'failed', 'the event is permanently failed');
  check(event.attempts === maxAttempts, `retries stopped after ${maxAttempts} attempts`);
  check((await printProcessedOrders([eventId])) === 0, 'no row in processed_orders');
  console.log(`Retry it by hand with:  curl -X POST ${API_URL.replace('api:', 'localhost:')}/events/${eventId}/retry`);
}

async function manualRetry(): Promise<void> {
  const { maxAttempts } = await getStats();
  const eventId = newEventId('retry');
  // Enough failures to use up the first budget, and exactly one more. With a
  // budget of 1 that one extra failure would use up the fresh budget as well,
  // so the event is made to succeed on its first attempt after the retry.
  const failures = maxAttempts > 1 ? maxAttempts + 1 : 1;
  const chargedAfterRetry = maxAttempts > 1 ? 1 : 0;
  console.log(`Sending ${eventId} with simulate=fail_then_succeed:${failures}: one failure more than the budget of ${maxAttempts}...`);
  await send(eventId, `fail_then_succeed:${failures}`);
  await follow(eventId, untilTerminal);
  console.log('Permanently failed. Requesting a manual retry (POST /events/:eventId/retry)...');
  const response = await fetch(`${API_URL}/events/${encodeURIComponent(eventId)}/retry`, { method: 'POST' });
  check(response.status === 202, 'manual retry accepted');
  const event = await follow(eventId, untilTerminal);
  printHistory(event);
  check(event.status === 'succeeded', 'succeeded within the fresh budget');
  check(event.attempts === failures + 1, `attempt numbers kept counting: it succeeded on attempt ${failures + 1}, not attempt 2`);
  check(
    event.budgetUsed === chargedAfterRetry && event.manualRetries === 1,
    `one manual retry; ${chargedAfterRetry} failure(s) charged to the fresh budget`,
  );
  check((await printProcessedOrders([eventId])) === 1, 'exactly one row in processed_orders');
}

async function awkward(): Promise<void> {
  const { maxAttempts } = await getStats();
  // [simulate value, expected status, expected attempts, what it shows]
  const cases: Array<readonly [unknown, 'succeeded' | 'failed', number, string]> = [
    [undefined, 'succeeded', 1, 'no simulate field at all'],
    [null, 'succeeded', 1, 'null'],
    [' ok ', 'succeeded', 1, 'surrounding spaces are ignored'],
    ['fail_then_succeed:0', 'succeeded', 1, 'zero failures'],
    // One failure is retried, unless the budget is a single attempt.
    maxAttempts > 1
      ? (['fail_then_succeed:1', 'succeeded', 2, 'one failure, then success'] as const)
      : (['fail_then_succeed:1', 'failed', 1, 'one failure, and the budget is only 1'] as const),
    ['slow:0', 'succeeded', 1, 'zero seconds'],
    ['slow:0.5', 'succeeded', 1, 'fractional seconds'],
    [`fail_then_succeed:${maxAttempts}`, 'failed', maxAttempts, 'exactly the budget: fails on the last allowed attempt'],
    ['fail_then_succeed:99999999999999999999', 'failed', maxAttempts, 'far above the cap'],
    ['explode', 'failed', 1, 'not in the contract: stored, then failed without retrying'],
    ['slow:-1', 'failed', 1, 'negative duration'],
    [42, 'failed', 1, 'not a string'],
  ];
  console.log(`Sending ${cases.length} events with awkward simulate values (MAX_ATTEMPTS=${maxAttempts})...`);
  const sent = cases.map(([simulate], i) => ({ eventId: newEventId(`awkward-${i}`), simulate }));
  const responses = await Promise.all(sent.map((item) => send(item.eventId, item.simulate)));
  check(responses.every((response) => response.status === 202), 'every one was accepted with 202 and stored');

  console.log('Waiting for all of them to finish (the retried ones wait out their backoff)...');
  const events = await Promise.all(
    sent.map(async (item) => {
      for (;;) {
        const event = await getEvent(item.eventId);
        if (TERMINAL.has(event.status)) return event;
        await sleep(500);
      }
    }),
  );
  console.table(
    events.map((event, i) => ({
      simulate: cases[i][0] === undefined ? '(absent)' : JSON.stringify(cases[i][0]),
      status: event.status,
      attempts: event.attempts,
      note: cases[i][3],
      lastError: event.lastError?.slice(0, 60) ?? '',
    })),
  );
  events.forEach((event, i) => {
    const [simulate, status, attempts] = cases[i];
    check(
      event.status === status && event.attempts === attempts,
      `simulate=${simulate === undefined ? '(absent)' : JSON.stringify(simulate)} -> ${status} after ${attempts} attempt(s)`,
    );
  });
  const rows = await printProcessedOrders(sent.map((item) => item.eventId));
  check(rows === cases.filter((c) => c[1] === 'succeeded').length, 'one processed_orders row per succeeded event, none for failed ones');
}

async function parallel(): Promise<void> {
  const count = 10;
  const slowSeconds = 5;
  const eventIds = Array.from({ length: count }, () => newEventId('slow'));
  console.log(`Sending ${count} independent events with simulate=slow:${slowSeconds}...`);
  const startedAt = Date.now();
  await Promise.all(eventIds.map((eventId) => send(eventId, `slow:${slowSeconds}`)));
  const events = await Promise.all(eventIds.map((eventId) => follow(eventId, untilTerminal).catch(() => getEvent(eventId))));
  const elapsedMs = Date.now() - startedAt;

  const attempts = events.flatMap((event) => event.history.map((attempt) => ({ eventId: event.eventId, ...attempt })));
  console.table(
    attempts.map((attempt) => ({
      event: attempt.eventId,
      worker: attempt.workerId,
      started: attempt.startedAt.slice(11, 23),
      finished: attempt.finishedAt?.slice(11, 23),
      result: attempt.result,
    })),
  );
  const perWorker: Record<string, number> = {};
  for (const attempt of attempts) perWorker[attempt.workerId] = (perWorker[attempt.workerId] ?? 0) + 1;
  console.log('Events per worker:', perWorker);
  console.log(`All ${count} finished in ${seconds(elapsedMs)}; one at a time would take ${count * slowSeconds}s.`);
  check(events.every((event) => event.status === 'succeeded'), 'every event succeeded');
  check(elapsedMs < (count * slowSeconds * 1000) / 2, 'events ran concurrently, not one after another');
  check(Object.keys(perWorker).length >= 2, 'more than one worker took part');
  check((await printProcessedOrders(eventIds)) === count, `${count} rows in processed_orders, one per event`);
}

async function slowerThanLease(): Promise<void> {
  const eventId = newEventId('long');
  console.log(`Sending ${eventId} with simulate=slow:45, three times the default 15 s lease...`);
  await send(eventId, 'slow:45');
  const event = await follow(eventId, untilTerminal);
  printHistory(event);
  check(event.status === 'succeeded', 'the event succeeded');
  check(event.history.length === 1, 'in a single attempt: heartbeats kept the lease, nobody else took the event');
  check((await printProcessedOrders([eventId])) === 1, 'exactly one row in processed_orders');
}

/**
 * Sends a slow event and asks you to take its worker away from another
 * terminal: `docker kill` (a crash) or `docker compose stop` (a clean stop).
 */
async function workerGoesAway(mode: 'kill' | 'stop'): Promise<void> {
  const eventId = newEventId(mode === 'kill' ? 'crash' : 'stop');
  console.log(`Sending ${eventId} with simulate=slow:40...`);
  await send(eventId, 'slow:40');
  const claimed = await follow(eventId, (event) => event.status === 'processing');
  const victim = claimed.lockedBy ?? 'unknown';
  // Worker ids are "<compose service>#<per-boot suffix>", e.g. "worker-b#3f9c".
  const service = victim.split('#')[0];
  console.log('');
  console.log(`>>> ${victim} is processing it. From another terminal, run now:`);
  console.log(
    mode === 'kill'
      ? `>>>     docker kill ${COMPOSE_PROJECT}-${service}-1`
      : `>>>     docker compose stop ${service}`,
  );
  console.log(`>>> (afterwards, bring it back with:  docker compose up -d ${service})`);
  console.log('');
  console.log(
    mode === 'kill'
      ? 'Watching the event. After the kill its lease expires within 15 s, and another worker takes it over...'
      : 'Watching the event. On SIGTERM the worker hands it back at once, and another worker takes it over...',
  );
  const event = await follow(eventId, untilTerminal, 600_000);
  printHistory(event);

  const expected = mode === 'kill' ? 'lease_expired' : 'released';
  const lastAttempt = event.history[event.history.length - 1];
  const interrupted = event.history.find((attempt) => attempt.result === expected);
  check(event.status === 'succeeded', 'the event succeeded');
  if (interrupted) {
    check(lastAttempt.workerId !== victim, `finished by another worker process (${lastAttempt.workerId})`);
    check(event.budgetUsed === 0, 'the interruption was not charged to the retry budget');
    if (mode === 'stop') {
      const handBackMs = new Date(lastAttempt.startedAt).getTime() - new Date(interrupted.finishedAt ?? 0).getTime();
      console.log(`Picked up again ${seconds(handBackMs)} after the hand-back (no lease to wait out).`);
    }
  } else {
    console.log(`NOTE  ${victim} was not ${mode === 'kill' ? 'killed' : 'stopped'} in time, so there was nothing to recover. Run the scenario again.`);
  }
  check((await printProcessedOrders([eventId])) === 1, 'exactly one row in processed_orders');
}

async function burst(): Promise<void> {
  const total = 500;
  const { maxAttempts } = await getStats();
  // Mostly plain events, with every kind of trouble mixed in.
  // The retried ones fail one time fewer than the budget allows, so they are
  // expected to succeed whatever MAX_ATTEMPTS is set to.
  const retried = `fail_then_succeed:${Math.max(1, maxAttempts - 1)}`;
  const kinds = (i: number): string =>
    i % 25 === 0 ? 'always_fail' : i % 10 === 0 ? retried : i % 7 === 0 ? 'slow:1' : 'ok';
  const batch = Array.from({ length: total }, (_, i) => ({ eventId: newEventId(`burst-${i}`), simulate: kinds(i) }));
  const eventIds = batch.map((item) => item.eventId);
  const expectedFailed = batch.filter((item) => item.simulate === 'always_fail').length;

  console.log(`Sending ${total} events at once (${expectedFailed} of them always_fail)...`);
  const startedAt = Date.now();
  // While the burst is in flight, keep asking the API for stats to see that it still answers promptly.
  let probing = true;
  const probeMs: number[] = [];
  const probe = (async () => {
    while (probing) {
      const t = performance.now();
      await getStats();
      probeMs.push(performance.now() - t);
      await sleep(100);
    }
  })();

  const responses = await Promise.all(batch.map((item) => send(item.eventId, item.simulate)));
  const ingestMs = Date.now() - startedAt;
  const latencies = responses.map((response) => response.ms).sort((a, b) => a - b);
  const percentile = (p: number): string => `${Math.round(latencies[Math.floor((latencies.length - 1) * p)])}ms`;
  check(responses.every((response) => response.status === 202), `all ${total} answered 202 Accepted`);
  console.log(`Accepted in ${seconds(ingestMs)}; request latency p50=${percentile(0.5)} p95=${percentile(0.95)} max=${percentile(1)}`);

  for (;;) {
    const { rows } = await db.query<{ status: string; count: number }>(
      'SELECT status, count(*)::int AS count FROM webhook_events WHERE event_id = ANY($1::text[]) GROUP BY status',
      [eventIds],
    );
    const counts: Record<string, number> = { pending: 0, processing: 0, succeeded: 0, failed: 0 };
    for (const row of rows) counts[row.status] = row.count;
    console.log(`  [+${seconds(Date.now() - startedAt).padStart(6)}] ${JSON.stringify(counts)}`);
    if (counts.succeeded + counts.failed === total) {
      probing = false;
      await probe;
      probeMs.sort((a, b) => a - b);
      console.log(`API stayed responsive: ${probeMs.length} stats requests during the run, slowest ${Math.round(probeMs[probeMs.length - 1])}ms`);
      check(true, `every event reached a terminal state in ${seconds(Date.now() - startedAt)}`);
      check(counts.failed === expectedFailed, `${expectedFailed} always_fail events failed after ${maxAttempts} attempts; the other ${total - expectedFailed} succeeded`);
      break;
    }
    if (Date.now() - startedAt > 300_000) {
      probing = false;
      await probe;
      check(false, 'every event reached a terminal state within 5 minutes');
      break;
    }
    await sleep(1_000);
  }

  const orders = await db.query<{ rows: number; distinct_events: number }>(
    'SELECT count(*)::int AS rows, count(DISTINCT event_id)::int AS distinct_events FROM processed_orders WHERE event_id = ANY($1::text[])',
    [eventIds],
  );
  const { rows: orderRows, distinct_events: distinctEvents } = orders.rows[0];
  check(orderRows === total - expectedFailed && distinctEvents === orderRows, `processed_orders has ${orderRows} rows for ${total - expectedFailed} succeeded events, one each`);
}

// ------------------------------------------------------------------- main --

const scenarios: Record<string, { run: () => Promise<void>; summary: string }> = {
  duplicate: { run: duplicate, summary: 'same eventId 30 times, 25 of them simultaneously -> one row' },
  temporary: { run: temporary, summary: 'fails, waits out the backoff, then succeeds' },
  permanent: { run: permanent, summary: 'always fails; retries stop at MAX_ATTEMPTS' },
  'manual-retry': { run: manualRetry, summary: 'permanently failed event retried by hand; attempt numbers continue' },
  awkward: { run: awkward, summary: 'edge-case simulate values: zero, huge, fractional, unknown, not a string' },
  parallel: { run: parallel, summary: '10 slow events processed concurrently by both workers' },
  'slower-than-lease': { run: slowerThanLease, summary: 'one event that takes 3x the lease timeout' },
  crash: { run: () => workerGoesAway('kill'), summary: 'slow event; you docker kill its worker; another one recovers it' },
  stop: { run: () => workerGoesAway('stop'), summary: 'slow event; you docker compose stop its worker; it hands the event back' },
  burst: { run: burst, summary: '500 mixed events at once' },
};

async function main(): Promise<void> {
  const name = process.argv[2];
  if (name === 'all') {
    // Everything that needs no manual step.
    for (const key of ['duplicate', 'temporary', 'permanent', 'manual-retry', 'awkward', 'parallel', 'burst']) {
      console.log(`\n===== ${key}: ${scenarios[key].summary} =====`);
      await scenarios[key].run();
    }
    return;
  }
  const scenario = scenarios[name];
  if (!scenario) {
    console.log('Usage: demo <scenario>\n');
    for (const [key, value] of Object.entries(scenarios)) console.log(`  ${key.padEnd(18)} ${value.summary}`);
    console.log(`  ${'all'.padEnd(18)} every scenario above except crash, stop and slower-than-lease`);
    process.exitCode = name ? 1 : 0;
    return;
  }
  console.log(`===== ${name}: ${scenario.summary} =====`);
  await scenario.run();
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => db.end());
