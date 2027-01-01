BEGIN;

CREATE TABLE IF NOT EXISTS branches (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  address TEXT NOT NULL,
  lat DOUBLE PRECISION NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng DOUBLE PRECISION NOT NULL CHECK (lng BETWEEN -180 AND 180),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS branch_menu_items (
  branch_id BIGINT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  menu_item_id BIGINT NOT NULL REFERENCES menu_items(id) ON DELETE CASCADE,
  is_available BOOLEAN NOT NULL DEFAULT TRUE,
  price_override_cents INTEGER CHECK (price_override_cents IS NULL OR price_override_cents >= 0),
  PRIMARY KEY (branch_id, menu_item_id)
);
ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS image_url TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS branch_id BIGINT REFERENCES branches(id);
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('CUSTOMER', 'ADMIN', 'BRANCH_ADMIN'));
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_branch_admin_check;
ALTER TABLE users ADD CONSTRAINT users_branch_admin_check CHECK (role <> 'BRANCH_ADMIN' OR branch_id IS NOT NULL);

ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS dietary_type TEXT;
UPDATE menu_items SET dietary_type = CASE WHEN is_vegetarian THEN 'VEG' ELSE 'NON_VEG' END WHERE dietary_type IS NULL;
ALTER TABLE menu_items ALTER COLUMN dietary_type SET DEFAULT 'VEG';
ALTER TABLE menu_items ALTER COLUMN dietary_type SET NOT NULL;
DO $$ BEGIN
  ALTER TABLE menu_items ADD CONSTRAINT menu_items_dietary_type_check CHECK (dietary_type IN ('VEG', 'NON_VEG'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE orders ADD COLUMN IF NOT EXISTS branch_id BIGINT REFERENCES branches(id);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS customer_lat DOUBLE PRECISION CHECK (customer_lat IS NULL OR customer_lat BETWEEN -90 AND 90);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS customer_lng DOUBLE PRECISION CHECK (customer_lng IS NULL OR customer_lng BETWEEN -180 AND 180);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS customer_address TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS distance_km NUMERIC(8,3) CHECK (distance_km IS NULL OR distance_km >= 0);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_fee_cents INTEGER NOT NULL DEFAULT 0 CHECK (delivery_fee_cents >= 0);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_mode TEXT CHECK (delivery_mode IS NULL OR delivery_mode IN ('FREE_LOCAL', 'RAPIDO'));
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_check;
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_total_check;
ALTER TABLE orders ADD CONSTRAINT orders_total_check CHECK (total_cents = subtotal_cents - discount_cents + delivery_fee_cents);
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_status_check;
ALTER TABLE orders ADD CONSTRAINT orders_status_check CHECK (status IN ('PLACED', 'PENDING_PAYMENT', 'CONFIRMED', 'PREPARING', 'READY_FOR_PICKUP', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED'));

CREATE TABLE IF NOT EXISTS payments (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id BIGINT NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  gateway_order_id TEXT UNIQUE,
  gateway_payment_id TEXT UNIQUE,
  method TEXT NOT NULL CHECK (method IN ('UPI', 'CARD')),
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PAID', 'FAILED', 'REFUNDED')),
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS deliveries (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id BIGINT NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  external_booking_id TEXT,
  rider_name TEXT,
  rider_phone TEXT,
  tracking_url TEXT,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'CREATED', 'ASSIGNED', 'PICKED_UP', 'DELIVERED', 'CANCELLED', 'FAILED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO branches (name, address, lat, lng) VALUES
  ('Tasty Bites MG Road (Sample)', 'M.G. Road, Yellappa Chetty Layout, Shivanchetti Gardens, Bengaluru, Karnataka 560001', 12.972953, 77.617044),
  ('Tasty Bites Indiranagar (Sample)', '100 Feet Road, Indiranagar, Bengaluru, Karnataka 560038', 12.977880, 77.640980)
ON CONFLICT (name) DO NOTHING;
INSERT INTO branch_menu_items (branch_id, menu_item_id)
SELECT b.id, m.id FROM branches b CROSS JOIN menu_items m WHERE b.name LIKE 'Tasty Bites % (Sample)'
ON CONFLICT (branch_id, menu_item_id) DO NOTHING;

-- Run as the database owner with: psql -v app_user="$APP_DB_USER" -f this_file
GRANT SELECT ON branches TO :"app_user";
GRANT SELECT, INSERT, UPDATE ON branch_menu_items, payments, deliveries TO :"app_user";
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO :"app_user";
COMMIT;
