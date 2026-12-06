# Reliable Webhook Processor

Receives webhook events over HTTP, stores them, and processes them in background workers. It stays correct when deliveries are duplicated, processing fails, or a worker is killed mid-event.

TypeScript throughout: NestJS API and workers, Next.js operations page, PostgreSQL.

## Run it

```sh
docker compose up --build
```

| | |
|---|---|
| Operations page | http://localhost:3000 |
| API | http://localhost:4000 (`POST /webhooks`) |

That starts PostgreSQL, applies the schema, and runs the API, two workers (`worker-a`, `worker-b`) and the frontend. Nothing else to install. Ports 3000 and 4000 must be free. `docker compose down -v` removes everything including the data.

Send the example event:

```sh
curl -i -X POST http://localhost:4000/webhooks -H 'content-type: application/json' \
  -d '{"eventId":"evt_123","type":"order.created","data":{"orderId":"ORD-1001","customerId":"CUS-42","simulate":"fail_then_succeed:2"}}'
```

```sh
docker compose exec db psql -U webhooks -d webhooks -c "SELECT * FROM processed_orders"
```

## Reproduce the scenarios

Each scenario is one command. It sends the events, follows them, prints the attempt history and the `processed_orders` rows read straight from the table, and ends with `PASS`/`FAIL` lines.

```sh
docker compose run --rm demo <scenario>
```

| Scenario | What it does | What it shows |
|---|---|---|
| `duplicate` | Same `eventId` 25 times at once, each with a different payload, then 5 more after processing | 30 × `202`, first payload kept, **one** `processed_orders` row |
| `temporary` | `fail_then_succeed:2` | Attempts 1 and 2 fail, attempt 3 succeeds, backoff in between |
| `permanent` | `always_fail`, then waits 10 s more | Stops after `MAX_ATTEMPTS` (5) failures, status `failed`, no row |
| `manual-retry` | `fail_then_succeed:6` (one more than the budget), then a manual retry | Fails at 5, the retry gives a fresh budget, succeeds on attempt **7** |
| `awkward` | 12 edge-case `simulate` values: absent, `null`, `" ok "`, `fail_then_succeed:0`, `slow:0.5`, a 20-digit N, `explode`, `slow:-1`, `42`, … | Every one is accepted and stored; each ends exactly as the contract says |
| `parallel` | 10 × `slow:5` | Split 5/5 over both workers, all done in ~6 s instead of 50 s |
| `slower-than-lease` | `slow:45` against a 15 s lease | One attempt: the heartbeat keeps the lease |
| `crash` | `slow:40`, then tells you which container to `docker kill` | Lease expires, another worker finishes it, one row |
| `stop` | `slow:40`, then tells you which worker to `docker compose stop` | The worker hands the event back at once; another worker finishes it, one row |
| `burst` | 500 mixed events at once | All `202`, API latency during the run, every event terminal, row count matches |
| `all` | Everything above except `crash`, `stop` and `slower-than-lease` | |

**Worker crash**, in two terminals:

```sh
docker compose run --rm demo crash          # terminal 1: prints the worker holding the event
docker kill webhook-relay-worker-a-1        # terminal 2: exactly the command terminal 1 printed
docker compose up -d worker-a               # afterwards, to bring it back
```

Terminal 1 keeps following the event: `processing on worker-a#…` → attempt closed as `lease_expired` (≤ 17 s after the kill; 16.2 s measured) → `processing on worker-b#…` → `succeeded`, with exactly one `processed_orders` row and nothing charged to the retry budget. `demo stop` is the same with `docker compose stop worker-a`. There the attempt is closed as `released`, and the other worker picks the event up within a second; nothing waits for the lease.

**Check the invariants yourself** at any time. Each line must show 0:

```sql
-- docker compose exec db psql -U webhooks -d webhooks
SELECT count(*) AS succeeded_without_row FROM webhook_events e
 WHERE status = 'succeeded' AND NOT EXISTS (SELECT 1 FROM processed_orders o WHERE o.event_id = e.event_id);
SELECT count(*) AS row_without_success FROM processed_orders o
  JOIN webhook_events e USING (event_id) WHERE e.status <> 'succeeded';
SELECT count(*) AS stuck FROM webhook_events
 WHERE status = 'processing' AND lease_expires_at < now() - interval '30 seconds';
```

(A second row for the same event is impossible: `event_id` is the primary key of `processed_orders`.)

**Tests**: 105 in total. 48 of them run against a real PostgreSQL and cover concurrency, duplicates, retries and crash recovery.

```sh
docker compose run --rm tests
```

## Architecture

```mermaid
flowchart LR
  S[Sender] -->|POST /webhooks| API[NestJS API]
  API -->|INSERT ... ON CONFLICT DO NOTHING| DB[(PostgreSQL)]
  API -->|202 after commit| S
  WA[worker-a] <-->|claim / heartbeat / complete / sweep| DB
  WB[worker-b] <-->|claim / heartbeat / complete / sweep| DB
  UI[Next.js operations page] -->|GET /events, POST retry| API
```

PostgreSQL is the only datastore and is also the queue. The row in `webhook_events` *is* the job, so "accept the event" and "enqueue it" are one write. "Do the business action" and "mark the event done" are one SQL statement. There is no second system to keep in step.

| Table | Purpose |
|---|---|
| `webhook_events` | One row per `eventId` (unique). Payload, status, lifetime attempt counter, retry budget, next attempt time, lease. |
| `processed_orders` | The business record. `event_id` is the **primary key**. |
| `processing_attempts` | One row per attempt: worker, start, finish, result, error. |

```mermaid
stateDiagram-v2
  [*] --> pending: POST /webhooks
  pending --> processing: claimed (attempts + 1, lease starts)
  processing --> succeeded: business row written
  processing --> pending: failed, budget left (backoff)
  processing --> pending: lease expired or handed back (at once, not charged)
  processing --> failed: failed, budget spent, or event unprocessable
  failed --> pending: manual retry (fresh budget)
```

**How an event moves**

1. **Ingest.** The API checks the envelope (`eventId`, `type`, `data.orderId`) and runs `INSERT ... ON CONFLICT (event_id) DO NOTHING`. It answers `202` only after that statement has committed, for new and duplicate deliveries alike.
2. **Claim.** Each worker polls every 250 ms. One statement selects a due event with `FOR UPDATE SKIP LOCKED`, marks it `processing`, increments `attempts`, sets a 15 s lease and inserts the attempt row. A worker has 5 slots but claims one event per poll, so a handful of events arriving together is shared between the workers. A finished attempt triggers the next poll at once.
3. **Process.** The handler runs with no transaction open, because it may take arbitrarily long. Every 5 s a heartbeat extends the lease of everything the worker holds.
4. **Complete.** One statement: `UPDATE webhook_events SET status='succeeded' WHERE id=? AND status='processing' AND attempts=?`, and, reading from that update's result, `INSERT INTO processed_orders ... ON CONFLICT (event_id) DO NOTHING` plus closing the attempt row. A failure is the same shape: back to `pending` with backoff, or `failed` once the budget is spent.

**How workers coordinate**

- **`FOR UPDATE SKIP LOCKED`** hands each due event to exactly one claimer. The others skip the locked row instead of waiting for it.
- **Lease + heartbeat** tells a slow worker from a dead one. A live worker keeps renewing, so `slow:N` can exceed the lease by any factor. A dead worker stops renewing, and the lease runs out.
- **Sweep.** About once a second every worker also looks for `processing` events whose lease has expired. It closes the abandoned attempt as `lease_expired` and puts the event straight back to `pending`. Before every sweep a worker renews its own leases, so it never reaps its own live work, even after a clock jump.
- **Fencing.** `attempts` increases on every claim and never resets, so it identifies the attempt that currently owns the event. Every completion, heartbeat and hand-back is conditional on it. A worker that lost its lease matches zero rows and writes nothing.
- **Clean shutdown.** On `SIGTERM` (`docker compose stop`, a deploy) a worker stops claiming and interrupts its running handlers. It lets results already being written finish, then hands the interrupted events back to `pending` in one fenced statement (attempt result `released`). `SIGKILL` (`docker kill`) skips all of that and falls back to the lease.

All time comparisons use the database clock (`now()`), so the workers' clocks do not need to agree.

## Libraries

| Library | Why |
|---|---|
| **NestJS 11** | Required. The API is a normal Nest app. Each worker is a Nest *standalone application context*: the same modules and dependency injection, with no HTTP server. So the API and the workers share the config and database modules, and the worker's clean shutdown uses Nest's lifecycle hooks. |
| **PostgreSQL 16 as the queue** | The hard part of the brief is keeping the event state and the business row consistent. With both in one database, that is a single statement. A Redis queue (BullMQ) would add a dual write between "event stored" and "job enqueued", which needs an outbox. The exactly-once row would still have to be enforced in PostgreSQL. |
| **node-postgres, raw SQL** | Correctness lives in about six SQL statements (`SKIP LOCKED`, fenced updates, data-modifying CTEs, `ON CONFLICT`). I wanted them visible and exactly as written, not generated by an ORM. |
| **Jest + ts-jest + supertest** | Nest's default test stack. The integration tests run against a real PostgreSQL, because the locking behaviour under test cannot be faked. |
| **Next.js 16 (App Router)** | Required. A server component fetches from the API and a server action triggers the retry. The browser never talks to the API, so no CORS setup is needed. |
| No validation library | The envelope has four fields. A 40-line pure function, unit-tested, also lets a malformed re-delivery be handled specially (see Decisions). |
| Own migration runner | 45 lines: ordered `.sql` files, a `schema_migrations` table and an advisory lock. It has no checksums. With more than one migration, or a team, I would use `node-pg-migrate`. |

## Correctness guarantees

**An acknowledged event is never lost.** `202` is sent after the insert commits. Processing state lives only in the database; workers hold nothing in memory that matters.

**One event per `eventId`, first payload wins.** A `UNIQUE` constraint plus `ON CONFLICT DO NOTHING`. Under simultaneous inserts PostgreSQL lets one win; the others wait for it to commit and then do nothing. *Test: 50 simultaneous HTTP deliveries → 50 × 202, one row.*

**Exactly one `processed_orders` row per succeeded event, none otherwise.** Three independent reasons:
1. There is one event row, so there is one job.
2. The business insert reads its row from the fenced `succeeded` update *in the same statement*. The row exists if and only if the event is `succeeded`, and only the current attempt can produce it.
3. `event_id` is the primary key of `processed_orders` and the insert is `ON CONFLICT DO NOTHING`, so even a bug elsewhere could not add a second row.

**No two workers hold the same event.** `SKIP LOCKED` at claim time. Afterwards the row is `processing` and matches no claim until its lease expires or it is handed back. *Test: 8 claimers race over 300 events → each claimed exactly once.*

**A worker killed at any point leaves a recoverable state.** Every state change is a single statement, so there is never an open transaction between two round trips.

| Killed… | State left behind | Recovery |
|---|---|---|
| before the claim statement commits | event still `pending` | claimed normally |
| after claiming, during the handler | `processing`, lease stops being renewed | sweep → `pending` → another worker |
| while the completion statement runs | PostgreSQL applies all of it or none: either `succeeded` with one row, or `processing` with no row | nothing to do / as above |
| after the commit, before it saw the reply | `succeeded`, one row | nothing to do |

"After the business action but before marking complete" cannot leave a row behind, because the two are one statement. *Tests:*
- The completion statement is blocked part-way and its database session killed → 0 rows, still `processing`; recovery → 1 row.
- A row forcibly pre-inserted → recovery still ends with 1 row.

**A worker that lost its lease cannot write.** Completion, heartbeat and hand-back are all fenced on the attempt number. *Tests:*
- A stale worker's success, failure, heartbeat and hand-back are all rejected.
- A stalled worker and its replacement both run the handler, and exactly one row results.

**No event stays in `processing` once its worker stops heartbeating.** Any live worker's sweep returns it to `pending` after the lease (15 s), whether the worker crashed, froze or lost its connection. A frozen session cannot pin the row either: no write leaves a transaction open, and every session also runs with `idle_in_transaction_session_timeout` and `statement_timeout` of 10 s. (A handler that hangs inside a *live*, heartbeating worker is a different case; see Known limitations.)

**Retries are bounded.** Each failed attempt adds one to `budget_used`. At `MAX_ATTEMPTS` the event becomes `failed`, and no query matches it until a manual retry. *Test: `always_fail` → exactly 3 attempts (test config), then nothing for longer than the maximum backoff.*

**The simulate contract holds for awkward values.**
- `fail_then_succeed:N` compares N with the lifetime attempt number. N above the cap fails permanently, and keeps counting after a manual retry.
- `slow:N` sleeps outside any transaction while the heartbeat runs, so N above the lease is still one attempt. N above Node's 24.8-day timer limit is slept in chunks.
- Zero, decimals (`slow:0.5`), surrounding spaces, `null`, an absent field and N too large for a double all behave.
- A value outside the contract (`explode`, `slow:-1`, `42`) is still stored. It then fails on its first attempt, with the reason in its history. *Demo: `awkward`.*

## Known limitations

- **A stalled worker overlaps with its replacement.** A worker can freeze (`docker pause`, a long GC pause, lost database connectivity) for longer than the lease. Another worker then reclaims the event while the first is still running the handler. Both run, but only one can commit. That is harmless here because the business action is a write in the fenced statement. If the handler called an external service, that call would happen twice and would need its own idempotency key. The same applies after a database outage or a forward clock step longer than the lease: a worker that sweeps first can reap *other* workers' healthy work. This happened for real during testing. The laptop went into standby for 7 minutes in the middle of a `slow:45` run, and the Docker VM froze. On resume the database clock had jumped past every lease. The event was re-run once on the other worker and still ended with exactly one row and nothing charged to its budget. (That incident is also why a worker now renews its own leases before every sweep: its monotonic clock had stood still, so it had judged its own lease fresh and reaped itself.)
- **Recovery after `docker kill` takes 10–17 s.** The lease (15 s) has to run out since the last heartbeat (up to 5 s earlier), plus up to about 1.3 s until the next sweep. Measured: a worker killed 0.35 s after claiming the event (so the full lease had to run out) had its event running on the other worker 16.2 s later. A clean `docker compose stop` took 0.6 s, and the event was running elsewhere 0.3 s after the hand-back.
- **An interrupted event starts again from zero.** `slow:40` interrupted at second 30 runs for another 40 s on the next worker. There is no checkpointing.
- **There is no maximum attempt duration.** `slow:N` has to hold for any N, so a healthy worker heartbeats for as long as the handler runs. The lease detects dead or frozen processes, not stuck handlers. A handler that hangs forever inside a live worker keeps its event and its slot forever, and ten such events (2 workers × 5 slots) stall the queue.
- **An event that crashes its worker is retried forever.** Crashes and hand-backs do not use up the retry budget (see Decisions), and nothing caps how often one event may be recovered. An event that reliably killed the process would therefore loop, taking out one worker per round, and would never reach `failed`, so it would never show up on the failed list. Nothing in this system can do that: the handler is simulated and cannot crash the process. A separate stall budget is the fix, and it is the second item below.
- **If the result cannot be written** (database unreachable at that moment), the worker tries again at 0.25 s, 1 s and 3 s while still holding the lease. After that it gives up; the lease expires and the event is redone, and the finished-but-unrecorded attempt shows as `lease_expired`.
- **With no worker running, nothing is recovered.** Sweeping is done by the workers. Events wait in `pending`/`processing` until one starts.
- **Polling.** An idle worker polls every 250 ms, so pickup latency is up to that, and each idle worker issues about 5 small queries per second.
- **No ordering.** Two events for the same order may be processed concurrently or out of order.
- **Unbounded growth.** Events and attempts are never deleted, and `/events/stats` counts with a scan. Each heartbeat writes a new version of the event row (an in-place HOT update, since no indexed column changes), so vacuum has work proportional to in-flight time.
- **`order_id` is not unique.** Two different `eventId`s for the same order produce two rows. `eventId` is the identity, as the brief states.
- **The payload is stored as parsed JSON (`jsonb`)**, not byte for byte:
  - Key order and whitespace are not kept, and a repeated key keeps its last value.
  - A numeric `orderId` above 2^53 loses precision in the JSON parser.
  - Bodies over 100 kB are rejected (`413`), and so are ids over 255 characters.
  - A string PostgreSQL cannot store (an escaped NUL or a lone surrogate) gets `400`.
- **"A malformed re-delivery of a known `eventId` is a duplicate" holds once the first delivery has been acknowledged.** It is a read followed by a decision. A malformed copy racing the very first valid delivery can still get `400`.
- **The heartbeat runs on the worker's event loop.** A CPU-bound handler that blocked it for longer than the lease would lose the event.
- **A worker that cannot reach the database degrades only itself.** Every statement is bounded by a server-side `statement_timeout` and a client-side `query_timeout` of about 10 s, so a hung socket costs that worker seconds rather than the minutes TCP would otherwise retry for. While it is stuck it claims nothing, and its own events are recovered by the other workers.

## Decisions

Where the brief left a choice open:

- **Lease + heartbeat + fencing.** The first version of this repository used session advisory locks: the event was owned by a database connection. They recover from `docker kill` instantly, but:
  - a worker that freezes while still connected holds its event indefinitely;
  - a connection cut without a reset holds it for about two hours (TCP keepalive);
  - every in-flight event pins a connection;
  - it is incompatible with transaction-mode poolers.

  A fixed visibility timeout was not an option either, because it breaks on `slow:N` longer than the timeout. Leases trade instant recovery for 10–17 s, and in return recover from every way a worker can disappear.
- **Every state change is one SQL statement** (data-modifying CTEs). The strongest answer to "crashed after the business action" is that the state cannot exist. It also means no transaction is ever held open across a network round trip, which a frozen worker could otherwise use to pin a row. The idempotent insert stays as a second line of defence.
- **A crash or a clean hand-back does not use up the retry budget.** `MAX_ATTEMPTS` counts *failed* attempts per budget, the first attempt included. Default 5; backoff 1 s, 2 s, 4 s, 8 s (±20 % jitter), capped at 60 s, so an `always_fail` event is permanently failed after about 15–17 s. A lost lease is the worker's fault, not the event's. The alternative, charging it, would let a worker crash on the last attempt (or any crash with `MAX_ATTEMPTS=1`) permanently fail an event that never failed, and every deploy would cost every in-flight event an attempt. The cost of this choice is the poison-event loop under Known limitations. Attempt numbers still count every attempt, so the history shows crashes.
- **`SIGTERM` hands work back; `SIGKILL` is a crash.** Deploys and restarts are far more common than crashes. A hand-back lets another worker start at once instead of after the lease. `init: true` in Compose is what delivers `SIGTERM` to Node; as PID 1 without it, Node would ignore the signal and be killed after 10 s.
- **A `simulate` value outside the contract is stored, then failed without retries.** Only a body that does not identify an event (no `eventId`, `type`, `data` object or `data.orderId`) is refused with `400`. The risk is one-sided. If a sender's event gets `400`, it leaves no trace. If it gets `202`, it shows up on the operations page as `failed`, with the reason, and can be retried after a fix. The worker interprets the contract; the API does not.
- **A malformed re-delivery of a known `eventId` gets `202`.** The event is identified by `eventId` alone, and a later payload is ignored anyway. A re-delivery with a *different* valid payload is logged as a warning.
- **`fail_then_succeed:N` uses the lifetime attempt number**, which is what "by attempt number" and "attempt numbers do not reset" together imply.
- **Manual retry** resets `budget_used` to 0, adds one to `manual_retries`, makes the event claimable immediately, and leaves `attempts` alone. Only a `failed` event can be retried (`409` otherwise, `404` if unknown). The status check is part of the `UPDATE`, so two simultaneous clicks cannot both go through.
- **Four statuses.** "Waiting to retry" is `pending` with `next_attempt_at` in the future and `attempts > 0`; the operations page shows it as "retry in 3.2 s".
- **5 slots per worker, one claim per poll.** Slots stop one slow event from blocking the others on the same worker. Claiming one at a time spreads small batches over both workers. Without it, the first worker to poll took all 3–4 events in most trials.
- **Worker ids carry a per-start suffix** (`worker-a#3f9c`). A restarted worker is therefore never mistaken for the process that died, and the history shows who really did what.
- **`restart: unless-stopped`.** A process that exits by itself comes back. A container you `docker kill` stays down, so the crash demonstration shows a *different* worker recovering.
- **`type` is stored but not interpreted.** Every event runs the same business action.
- **The operations page reads through the API**, not the database, so only one place knows the schema.

## What I'd do next

In this order, because each item removes the largest remaining risk:

1. **A deadline per attempt.** A handler timeout that fails the attempt, with `slow:N` as the one documented exception. A hung handler pinning a slot forever is the limitation most likely to hurt in production.
2. **A stall limit.** Count lease expiries separately from failures, as BullMQ's `maxStalledCount` does, and fail an event after, say, 10 of them. That closes the poison-event loop without charging ordinary crashes.
3. **Metrics and alerts.** Queue depth, age of the oldest pending event, lease expiries and hand-backs per minute, failed count. The system recovers by itself, which means problems stay invisible without these.
4. **`LISTEN/NOTIFY` wake-ups**, keeping the poll as a fallback. They cut pickup latency and idle queries. It is an optimisation, so it comes after the safety items.
5. **Retention.** Partition or archive completed events and attempts once the audit requirement is known.
6. **Idempotency keys for external side effects**, the moment the business action stops being a write to this database.
7. **Authentication** on the operations endpoints and signature verification on `/webhooks` (out of scope here).

## Layout

```
backend/
  migrations/001_initial_schema.sql   tables, constraints, indexes
  src/events/                         API: ingestion, validation, read side, manual retry
  src/worker/queue.repository.ts      claim, heartbeat, fenced completion, sweep, hand-back (one statement each)
  src/worker/worker.service.ts        the worker loop and its shutdown
  src/worker/order-processor.ts       the simulated business work
  src/cli/demo.ts                     the scenarios above
  test/integration/                   concurrency, duplicates, retries, crash recovery (real PostgreSQL)
  test/unit/                          simulate parsing, backoff, validation, config
frontend/app/page.tsx                 the operations page
compose.yaml
```

Configuration (environment; defaults in `compose.yaml`):

| Variable | Default | Meaning |
|---|---|---|
| `MAX_ATTEMPTS` | 5 | Failed attempts allowed per retry budget |
| `WORKER_CONCURRENCY` | 5 | Events one worker runs at the same time |
| `CLAIM_BATCH_SIZE` | 1 | Events a worker claims per poll |
| `LEASE_MS` | 15000 | How long a claim stays valid without a heartbeat |
| `HEARTBEAT_MS` | 5000 | Heartbeat interval; must be at most half the lease |
| `BACKOFF_BASE_MS` / `BACKOFF_MAX_MS` | 1000 / 60000 | Retry delay: base, doubling per failure, capped |
