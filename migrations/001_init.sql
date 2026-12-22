-- Amounts are integers in the currency's minor unit (cents, pence, yen).

CREATE TABLE payments (
  id                 text PRIMARY KEY,
  merchant_reference text,
  amount             bigint NOT NULL CHECK (amount > 0),
  currency           char(3) NOT NULL,
  capture_method     text NOT NULL CHECK (capture_method IN ('automatic', 'manual')),
  status             text NOT NULL,
  amount_captured    bigint NOT NULL DEFAULT 0,
  amount_refunded    bigint NOT NULL DEFAULT 0,
  card               jsonb NOT NULL,
  psp                text,
  psp_reference      text,
  attempt_id         text,
  error_code         text,
  error_message      text,
  routing            jsonb NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (amount_captured <= amount),
  CHECK (amount_refunded <= amount_captured)
);

CREATE INDEX payments_created_at_idx ON payments (created_at DESC);

-- One row per call to a PSP. The id doubles as the PSP's idempotency key.
CREATE TABLE payment_attempts (
  id            text PRIMARY KEY,
  -- Insertion order: attempts of one payment can share a timestamp.
  seq           bigserial NOT NULL,
  payment_id    text NOT NULL REFERENCES payments (id),
  psp           text NOT NULL,
  status        text NOT NULL,
  psp_reference text,
  error_code    text,
  error_message text,
  latency_ms    integer,
  resolved_by   text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX payment_attempts_payment_idx ON payment_attempts (payment_id);
CREATE INDEX payment_attempts_created_at_idx ON payment_attempts (created_at);
CREATE UNIQUE INDEX payment_attempts_psp_reference_idx
  ON payment_attempts (psp, psp_reference) WHERE psp_reference IS NOT NULL;

CREATE TABLE refunds (
  id            text PRIMARY KEY,
  payment_id    text NOT NULL REFERENCES payments (id),
  amount        bigint NOT NULL CHECK (amount > 0),
  currency      char(3) NOT NULL,
  status        text NOT NULL CHECK (status IN ('pending', 'succeeded', 'failed')),
  reason        text,
  psp           text NOT NULL,
  psp_reference text,
  error_code    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX refunds_payment_idx ON refunds (payment_id);

-- Client idempotency keys. A row is claimed (in_progress) before any work
-- starts, and holds the final response once the request completes.
CREATE TABLE idempotency_keys (
  scope         text NOT NULL,
  key           text NOT NULL,
  request_hash  text NOT NULL,
  status        text NOT NULL CHECK (status IN ('in_progress', 'completed')),
  response_code integer,
  response_body jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  completed_at  timestamptz,
  expires_at    timestamptz NOT NULL,
  PRIMARY KEY (scope, key)
);

CREATE INDEX idempotency_keys_expires_idx ON idempotency_keys (expires_at);

-- PSPs deliver webhooks at least once; the key drops duplicates.
CREATE TABLE webhook_events (
  psp         text NOT NULL,
  event_id    text NOT NULL,
  type        text NOT NULL,
  payload     jsonb NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (psp, event_id)
);
