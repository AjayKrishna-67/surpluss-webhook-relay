# Webhook Relay

Webhook Relay is a reliable webhook processor with background workers, retries, and crash recovery.

Run `docker compose up` from this directory with Docker Compose v2. Open http://localhost:3000 for operations. The NestJS API listens on http://localhost:4000. PostgreSQL data persists in a named volume. A one-shot migration service creates the schema before either worker starts.

## Send an event

From PowerShell:

```powershell
$event = @{ eventId = 'evt_123'; type = 'order.created'; data = @{ orderId = 'ORD-1001'; simulate = 'fail_then_succeed:2' } }
Invoke-RestMethod -Method Post -Uri http://localhost:4000/webhooks -ContentType application/json -Body ($event | ConvertTo-Json)
```

A valid request returns HTTP 202 after its insert commits. Repeated IDs preserve the original event, including its order ID. Omit `simulate` for immediate success or use `ok`, `always_fail`, `fail_then_succeed:N`, or `slow:N` (seconds). N is a nonnegative integer. Open the operations page, select an event ID to see history, and refresh to see progress. Failed events have a Retry button.

## Reproduce the scenarios

Use a second terminal while the stack is running. Each demo creates fresh IDs. Use the default retry budget and both workers for these examples.

```sh
docker compose exec api npm test
docker compose exec api npm run demo -- duplicate
docker compose exec api npm run demo -- temporary
docker compose exec api npm run demo -- permanent
docker compose exec api npm run demo -- parallel
docker compose exec api npm run demo -- crash
docker compose exec api npm run demo -- burst
```

The duplicate demo prints one order after concurrent submissions and a changed payload. Temporary failure succeeds on attempt 3. Permanent failure stops at the budget. The parallel demo checks overlapping timestamps on different workers. For the crash demo, immediately run the three commands it prints. They kill the owning worker with SIGKILL, wait for the surviving worker to finish the same event, display its history and order, and restart the killed worker. Burst submits 500 requests concurrently and waits for all 500 to succeed.

To inspect the business records directly:

```sh
docker compose exec db psql -U webhooks -d webhooks -c "SELECT * FROM processed_orders ORDER BY processed_at DESC LIMIT 10"
```

## Architecture and correctness

- NestJS validates and inserts incoming JSON. PostgreSQL's unique event ID and conflict handling serialize duplicate inserts. The database acts as both queue and system of record, so accepting an event requires one durable write.
- Two independent TypeScript workers scan eligible event IDs in bounded batches. Each uses a dedicated pg session and tries a nonblocking advisory lock keyed by the event's numeric primary key. After taking the lock it checks eligibility again and records the attempt in a short transaction. It holds the session lock through simulation and completion. A slow job has no expiring lease.
- Success inserts the business row, marks the event succeeded, and finishes the attempt in one transaction. The primary key on processed_orders.event_id adds an independent uniqueness guarantee. A crash before commit leaves no partial success. A crash after commit leaves a terminal event.
- When PostgreSQL detects a lost worker connection, its lock is released. The next owner records the open attempt as interrupted, then claims the event or marks it permanently failed if the budget is exhausted. The interrupted attempt's finish timestamp records detection time.
- Failed attempts become eligible after 1, 2, 4, … seconds, capped at 60 seconds. Set MAX_ATTEMPTS in the Compose environment or a project .env file before startup. The default is 4 including the initial attempt. Manual retry accepts only permanently failed events, resets budget_used, and preserves lifetime attempt numbers.
- Next.js renders the operations view on the server and forwards manual retry requests to the API. The pg driver gives workers explicit session ownership. Node's test runner and tsx run TypeScript integration tests against the live API, workers, and database.

## Limitations and next steps

The business effect here is a write to the same database. An external downstream service would need its own idempotency key or another delivery protocol. A network partition can delay release of a session lock until PostgreSQL detects the disconnect. A live but hung worker can hold a lock indefinitely. Worker health monitoring and explicit cancellation would be the first operational improvements. With many active jobs the polling workers revisit locked rows, so measure queue lag and lock contention before increasing worker count. Attempt history and completed records grow indefinitely; add a retention policy once audit requirements are known.

## Local Windows setup on this machine

The Windows launcher uses the Node.js and PostgreSQL runtimes provisioned for this checkout under `%LOCALAPPDATA%\SurplussWebhook`. From PowerShell in the project folder, run:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-local.ps1
```

Open http://localhost:3000. The API is at http://localhost:4000 and the local database listens on loopback port 55478. Data persists under `%LOCALAPPDATA%\SurplussWebhook\data`. The launcher uses this checkout's installed packages and production frontend build. For a clean clone on another computer, use Docker Compose.

Press Ctrl+C in the launcher terminal to stop all services. To stop a background launch from another PowerShell window:

```powershell
New-Item "$env:LOCALAPPDATA\SurplussWebhook\stop.request" -ItemType File -Force | Out-Null
```