CREATE TABLE IF NOT EXISTS webhook_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id text UNIQUE NOT NULL,
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','retry','succeeded','failed')),
  attempts integer NOT NULL DEFAULT 0,
  budget_used integer NOT NULL DEFAULT 0,
  available_at timestamptz NOT NULL DEFAULT now(),
  received_at timestamptz NOT NULL DEFAULT now(),
  last_error text
);
CREATE INDEX IF NOT EXISTS webhook_work ON webhook_events(id)
  WHERE status IN ('pending','processing','retry');
CREATE TABLE IF NOT EXISTS processed_orders (
  order_id text NOT NULL,
  event_id text PRIMARY KEY REFERENCES webhook_events(event_id),
  processed_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS processing_attempts (
  event_id text REFERENCES webhook_events(event_id),
  attempt integer NOT NULL,
  worker text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  result text NOT NULL DEFAULT 'running',
  error text,
  PRIMARY KEY(event_id, attempt)
);
