BEGIN;
CREATE TABLE IF NOT EXISTS payment_webhook_events (
  event_id TEXT PRIMARY KEY,
  payment_id TEXT NOT NULL,
  order_id BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL CHECK (event_type IN ('PAID', 'FAILED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS payment_webhook_events_payment_type_unique
  ON payment_webhook_events(payment_id, event_type);
GRANT SELECT, INSERT ON payment_webhook_events TO :"app_user";
COMMIT;
