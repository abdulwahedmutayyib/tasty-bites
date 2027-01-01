BEGIN;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS recipient_name TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS recipient_phone TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS location_source TEXT NOT NULL DEFAULT 'MANUAL';
ALTER TABLE orders ADD COLUMN IF NOT EXISTS base_delivery_fee_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS extra_ride_fare_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ;
UPDATE orders SET recipient_name=customer_name, recipient_phone=customer_phone WHERE recipient_name IS NULL OR recipient_phone IS NULL;
UPDATE orders SET extra_ride_fare_cents=delivery_fee_cents WHERE extra_ride_fare_cents=0 AND delivery_fee_cents>0;
ALTER TABLE orders ALTER COLUMN distance_km TYPE NUMERIC(10,6);
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_total_check;
ALTER TABLE orders ADD CONSTRAINT orders_total_check CHECK (total_cents = subtotal_cents - discount_cents + base_delivery_fee_cents + extra_ride_fare_cents);
ALTER TABLE orders ADD CONSTRAINT orders_location_source_check CHECK (location_source IN ('CURRENT_LOCATION','MAP_PICK','MANUAL'));
ALTER TABLE orders ADD CONSTRAINT orders_recipient_details_check CHECK (recipient_name IS NOT NULL AND recipient_phone IS NOT NULL);
ALTER TABLE orders ADD CONSTRAINT orders_delivery_fares_check CHECK (base_delivery_fee_cents >= 0 AND extra_ride_fare_cents >= 0);
ALTER TABLE deliveries ADD COLUMN IF NOT EXISTS attention_required BOOLEAN NOT NULL DEFAULT FALSE;
CREATE TABLE IF NOT EXISTS delivery_webhook_events (
  event_id TEXT PRIMARY KEY,
  external_booking_id TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(external_booking_id,status)
);
GRANT SELECT, INSERT, UPDATE ON orders TO :"app_user";
GRANT SELECT, INSERT, UPDATE ON deliveries TO :"app_user";
GRANT SELECT, INSERT ON delivery_webhook_events TO :"app_user";
COMMIT;
