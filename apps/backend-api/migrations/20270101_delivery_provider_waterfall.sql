BEGIN;

ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_provider TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS external_delivery_id TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_status TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS attention_required BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_delivery_status_check;
ALTER TABLE orders ADD CONSTRAINT orders_delivery_status_check
  CHECK (delivery_status IS NULL OR delivery_status IN ('SELF','REQUESTED','ASSIGNED','PICKED_UP','DELIVERED','CANCELLED','FAILED','TIMEOUT','NO_DRIVER'));
UPDATE orders SET delivery_provider='SELF',external_delivery_id=NULL,delivery_status='SELF',attention_required=FALSE
 WHERE delivery_mode='FREE_LOCAL' OR distance_km<=2;
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_self_delivery_guard;
ALTER TABLE orders ADD CONSTRAINT orders_self_delivery_guard
  CHECK (NOT (delivery_mode='FREE_LOCAL' OR (distance_km IS NOT NULL AND distance_km<=2))
    OR (delivery_provider='SELF' AND external_delivery_id IS NULL AND attention_required=FALSE));
ALTER TABLE deliveries DROP CONSTRAINT IF EXISTS deliveries_status_check;
ALTER TABLE deliveries ADD CONSTRAINT deliveries_status_check
  CHECK (status IN ('PENDING','CREATED','ASSIGNED','PICKED_UP','DELIVERED','CANCELLED','FAILED','TIMEOUT','NO_DRIVER'));

UPDATE orders o
   SET delivery_provider=CASE WHEN lower(d.provider) IN ('mock','rapido') THEN 'RAPIDO' ELSE upper(d.provider) END,
       external_delivery_id=d.external_booking_id,
       delivery_status=CASE WHEN d.status IN ('ASSIGNED','PICKED_UP','DELIVERED','CANCELLED','FAILED') THEN d.status ELSE 'REQUESTED' END,
       attention_required=d.attention_required
  FROM deliveries d
 WHERE d.order_id=o.id AND o.delivery_mode='RAPIDO' AND d.external_booking_id IS NOT NULL
   AND o.delivery_provider IS NULL;

CREATE TABLE IF NOT EXISTS delivery_attempts (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  external_delivery_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('REQUESTED','ASSIGNED','NO_DRIVER','CANCELLED','FAILED','TIMEOUT')),
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS delivery_attempts_one_assigned_per_order_idx
  ON delivery_attempts(order_id) WHERE status='ASSIGNED';
CREATE INDEX IF NOT EXISTS delivery_attempts_order_recent_idx ON delivery_attempts(order_id,created_at DESC);
CREATE OR REPLACE FUNCTION reject_self_delivery_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM orders WHERE id=NEW.order_id AND (delivery_mode='FREE_LOCAL' OR distance_km<=2)) THEN
    RAISE EXCEPTION 'Self-delivery orders cannot create external delivery attempts' USING ERRCODE='check_violation';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS delivery_attempts_self_delivery_guard ON delivery_attempts;
CREATE TRIGGER delivery_attempts_self_delivery_guard BEFORE INSERT OR UPDATE OF order_id ON delivery_attempts
  FOR EACH ROW EXECUTE FUNCTION reject_self_delivery_attempt();

INSERT INTO delivery_attempts(order_id,provider,external_delivery_id,status,error_message,created_at,updated_at)
SELECT d.order_id,CASE WHEN lower(d.provider) IN ('mock','rapido') THEN 'RAPIDO' ELSE upper(d.provider) END,d.external_booking_id,
       CASE WHEN d.status IN ('ASSIGNED','PICKED_UP','DELIVERED') THEN 'ASSIGNED'
            WHEN d.status='CANCELLED' THEN 'CANCELLED'
            WHEN d.status='FAILED' THEN 'FAILED'
            ELSE 'REQUESTED' END,
       NULL,d.created_at,d.updated_at
  FROM deliveries d
 WHERE d.external_booking_id IS NOT NULL AND d.provider <> 'SELF'
   AND NOT EXISTS (SELECT 1 FROM delivery_attempts a WHERE a.order_id=d.order_id AND a.external_delivery_id=d.external_booking_id);

ALTER TABLE delivery_webhook_events ADD COLUMN IF NOT EXISTS provider TEXT NOT NULL DEFAULT 'RAPIDO';
ALTER TABLE delivery_webhook_events DROP CONSTRAINT IF EXISTS delivery_webhook_events_external_booking_id_status_key;
CREATE UNIQUE INDEX IF NOT EXISTS delivery_webhook_events_provider_booking_status_idx
  ON delivery_webhook_events(provider,external_booking_id,status);

GRANT SELECT, INSERT, UPDATE ON orders TO :"app_user";
GRANT SELECT, INSERT, UPDATE ON deliveries TO :"app_user";
GRANT SELECT, INSERT, UPDATE ON delivery_attempts TO :"app_user";
GRANT SELECT, INSERT ON delivery_webhook_events TO :"app_user";
GRANT USAGE, SELECT ON SEQUENCE delivery_attempts_id_seq TO :"app_user";
COMMIT;
