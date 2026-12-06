-- One row per webhook, keyed by the sender's eventId.
-- This table is both the record of what was received and the work queue the
-- workers poll, so accepting an event and enqueueing it are a single write.
CREATE TABLE webhook_events (
  id               bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id         text        NOT NULL UNIQUE,
  type             text        NOT NULL,
  -- The first payload received for this eventId. Never overwritten.
  -- (jsonb keeps the content, not the original key order or whitespace.)
  payload          jsonb       NOT NULL,
  status           text        NOT NULL DEFAULT 'pending'
                               CHECK (status IN ('pending', 'processing', 'succeeded', 'failed')),
  -- Lifetime attempt counter. Never resets, so attempt numbers keep increasing
  -- across manual retries. Each claim increments it, which also makes it the
  -- fencing token: a result is only accepted from the attempt that is current.
  attempts         integer     NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  -- Retry budget: failed attempts since the event was received or last
  -- manually retried. At MAX_ATTEMPTS the event becomes 'failed' (so does an
  -- event the worker cannot process at all, on its first attempt). A manual
  -- retry sets it back to zero. Attempts lost to a worker crash or handed back
  -- on shutdown are not counted here: that is not the event's fault.
  budget_used      integer     NOT NULL DEFAULT 0 CHECK (budget_used >= 0),
  -- How many times an operator has given this event a fresh budget.
  manual_retries   integer     NOT NULL DEFAULT 0 CHECK (manual_retries >= 0),
  -- Earliest time a worker may claim the event (retry backoff lives here).
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  -- Lease: which worker holds the event, and until when. The worker extends
  -- the deadline with a heartbeat; if it stops, the lease runs out and the
  -- event is recovered.
  locked_by        text,
  lease_expires_at timestamptz,
  last_error       text,
  received_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT lease_held_exactly_while_processing CHECK (
    (status =  'processing' AND locked_by IS NOT NULL AND lease_expires_at IS NOT NULL) OR
    (status <> 'processing' AND locked_by IS NULL     AND lease_expires_at IS NULL)
  ),
  -- Every charged failure was an attempt.
  CONSTRAINT budget_within_attempts CHECK (budget_used <= attempts)
);

-- Claim query: "pending events that are due, oldest first".
CREATE INDEX webhook_events_due_idx ON webhook_events (next_attempt_at, id)
  WHERE status = 'pending';

-- Reaper query: "processing events whose lease has run out". At most
-- workers x concurrency rows are processing, so the reaper just filters them by
-- lease_expires_at. That column is deliberately not indexed: a heartbeat then
-- changes no indexed column, and PostgreSQL can apply it as a cheap in-place
-- (HOT) update instead of adding entries to every index every few seconds.
CREATE INDEX webhook_events_processing_idx ON webhook_events (id)
  WHERE status = 'processing';

-- The record of real work done. The primary key on event_id is the last line
-- of defence for "exactly one row per event": no code path can insert a second.
CREATE TABLE processed_orders (
  order_id     text        NOT NULL,
  event_id     text        PRIMARY KEY REFERENCES webhook_events (event_id),
  processed_at timestamptz NOT NULL DEFAULT now()
);

-- One row per processing attempt, written when the attempt is claimed and
-- closed when it ends:
--   succeeded     the business row was committed
--   failed        processing threw an error
--   lease_expired the worker stopped heartbeating (crashed or stalled) and the
--                 event was taken back
--   released      the worker shut down cleanly and handed the event back
CREATE TABLE processing_attempts (
  event_id       text        NOT NULL REFERENCES webhook_events (event_id),
  attempt_number integer     NOT NULL CHECK (attempt_number >= 1),
  worker_id      text        NOT NULL,
  started_at     timestamptz NOT NULL DEFAULT now(),
  finished_at    timestamptz,
  result         text        NOT NULL DEFAULT 'running'
                             CHECK (result IN ('running', 'succeeded', 'failed', 'lease_expired', 'released')),
  error          text,
  PRIMARY KEY (event_id, attempt_number),
  CONSTRAINT finished_exactly_when_not_running CHECK ((result = 'running') = (finished_at IS NULL))
);
