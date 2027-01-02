BEGIN;

CREATE TABLE IF NOT EXISTS users (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'CUSTOMER' CHECK (role IN ('CUSTOMER', 'ADMIN', 'BRANCH_ADMIN')),
  branch_id BIGINT,
  password_hash TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS menu_items (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL CHECK (category IN ('Combos', 'Burgers & Wraps', 'Snacks', 'Drinks')),
  price_cents INTEGER NOT NULL CHECK (price_cents >= 0),
  is_vegetarian BOOLEAN NOT NULL DEFAULT TRUE,
  dietary_type TEXT NOT NULL DEFAULT 'VEG' CHECK (dietary_type IN ('VEG', 'NON_VEG')),
  is_available BOOLEAN NOT NULL DEFAULT TRUE,
  image_url TEXT,
  is_global BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (name)
);

CREATE TABLE IF NOT EXISTS menu_add_ons (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  menu_item_id BIGINT NOT NULL REFERENCES menu_items(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  price_cents INTEGER NOT NULL CHECK (price_cents >= 0),
  is_available BOOLEAN NOT NULL DEFAULT TRUE,
  UNIQUE (menu_item_id, name)
);

CREATE TABLE IF NOT EXISTS offers (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL,
  label TEXT,
  discount_type TEXT NOT NULL CHECK (discount_type IN ('FIXED', 'PERCENT')),
  discount_value INTEGER NOT NULL CHECK (discount_value > 0),
  minimum_subtotal_cents INTEGER NOT NULL DEFAULT 0 CHECK (minimum_subtotal_cents >= 0),
  maximum_discount_cents INTEGER CHECK (maximum_discount_cents IS NULL OR maximum_discount_cents >= 0),
  menu_item_id BIGINT REFERENCES menu_items(id) ON DELETE CASCADE,
  category TEXT,
  branch_id BIGINT,
  starts_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ends_at TIMESTAMPTZ,
  is_active BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS orders (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  customer_name TEXT NOT NULL,
  customer_phone TEXT NOT NULL,
  recipient_name TEXT NOT NULL,
  recipient_phone TEXT NOT NULL,
  location_source TEXT NOT NULL DEFAULT 'MANUAL' CHECK (location_source IN ('CURRENT_LOCATION','MAP_PICK','MANUAL')),
  status TEXT NOT NULL DEFAULT 'PLACED' CHECK (status IN ('PLACED', 'PENDING_PAYMENT', 'CONFIRMED', 'PREPARING', 'READY_FOR_PICKUP', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED')),
  branch_id BIGINT,
  customer_lat DOUBLE PRECISION,
  customer_lng DOUBLE PRECISION,
  customer_address TEXT,
  distance_km NUMERIC(10,6) CHECK (distance_km IS NULL OR distance_km >= 0),
  delivery_fee_cents INTEGER NOT NULL DEFAULT 0 CHECK (delivery_fee_cents >= 0),
  base_delivery_fee_cents INTEGER NOT NULL DEFAULT 0 CHECK (base_delivery_fee_cents >= 0),
  extra_ride_fare_cents INTEGER NOT NULL DEFAULT 0 CHECK (extra_ride_fare_cents >= 0),
  delivered_at TIMESTAMPTZ,
  delivery_mode TEXT CHECK (delivery_mode IS NULL OR delivery_mode IN ('FREE_LOCAL', 'RAPIDO')),
  delivery_provider TEXT,
  external_delivery_id TEXT,
  delivery_status TEXT CHECK (delivery_status IS NULL OR delivery_status IN ('SELF','REQUESTED','ASSIGNED','PICKED_UP','DELIVERED','CANCELLED','FAILED','TIMEOUT','NO_DRIVER')),
  attention_required BOOLEAN NOT NULL DEFAULT FALSE,
  promo_code TEXT REFERENCES offers(code),
  subtotal_cents INTEGER NOT NULL CHECK (subtotal_cents >= 0),
  discount_cents INTEGER NOT NULL DEFAULT 0 CHECK (discount_cents >= 0),
  total_cents INTEGER NOT NULL CHECK (total_cents >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT orders_total_check CHECK (total_cents = subtotal_cents - discount_cents + base_delivery_fee_cents + extra_ride_fare_cents),
  CONSTRAINT orders_self_delivery_guard CHECK (NOT (delivery_mode='FREE_LOCAL' OR (distance_km IS NOT NULL AND distance_km<=2)) OR (delivery_provider='SELF' AND external_delivery_id IS NULL AND attention_required=FALSE))
);

CREATE TABLE IF NOT EXISTS order_items (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  menu_item_id BIGINT NOT NULL REFERENCES menu_items(id),
  item_name TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 20),
  unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents >= 0),
  add_ons JSONB NOT NULL DEFAULT '[]'::jsonb
);

CREATE INDEX IF NOT EXISTS orders_status_created_at_idx ON orders(status, created_at DESC);
CREATE INDEX IF NOT EXISTS order_items_order_id_idx ON order_items(order_id);
CREATE INDEX IF NOT EXISTS menu_items_active_category_idx ON menu_items(category, is_available);

CREATE TABLE IF NOT EXISTS branches (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  address TEXT NOT NULL,
  lat DOUBLE PRECISION NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng DOUBLE PRECISION NOT NULL CHECK (lng BETWEEN -180 AND 180),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
DO $$ BEGIN
  ALTER TABLE offers ADD CONSTRAINT offers_branch_id_fk FOREIGN KEY (branch_id) REFERENCES branches(id) ON DELETE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE orders ADD CONSTRAINT orders_branch_id_fk FOREIGN KEY (branch_id) REFERENCES branches(id);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE users ADD CONSTRAINT users_branch_id_fk FOREIGN KEY (branch_id) REFERENCES branches(id);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE users ADD CONSTRAINT users_branch_admin_check CHECK (role <> 'BRANCH_ADMIN' OR branch_id IS NOT NULL);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE TABLE IF NOT EXISTS branch_menu_items (
  branch_id BIGINT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  menu_item_id BIGINT NOT NULL REFERENCES menu_items(id) ON DELETE CASCADE,
  is_available BOOLEAN NOT NULL DEFAULT TRUE,
  price_override_cents INTEGER CHECK (price_override_cents IS NULL OR price_override_cents >= 0),
  PRIMARY KEY (branch_id, menu_item_id)
);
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
CREATE TABLE IF NOT EXISTS payment_webhook_events (
  event_id TEXT PRIMARY KEY,
  payment_id TEXT NOT NULL,
  order_id BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL CHECK (event_type IN ('PAID', 'FAILED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(payment_id, event_type)
);
CREATE TABLE IF NOT EXISTS deliveries (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id BIGINT NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  external_booking_id TEXT,
  rider_name TEXT,
  rider_phone TEXT,
  tracking_url TEXT,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'CREATED', 'ASSIGNED', 'PICKED_UP', 'DELIVERED', 'CANCELLED', 'FAILED', 'TIMEOUT', 'NO_DRIVER')),
  attention_required BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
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
CREATE TABLE IF NOT EXISTS delivery_webhook_events (
  event_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL DEFAULT 'RAPIDO',
  external_booking_id TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(provider,external_booking_id,status)
);

INSERT INTO menu_items (name, description, category, price_cents, is_vegetarian, dietary_type)
VALUES
  ('Garden Crunch Burger', 'Crispy veggie patty, lettuce, tomato, and house sauce.', 'Burgers & Wraps', 8990, TRUE, 'VEG'),
  ('Smoky Chicken Wrap', 'Grilled chicken, crunchy slaw, and smoky mayo.', 'Burgers & Wraps', 10900, FALSE, 'NON_VEG'),
  ('Family Feast Combo', 'Two burgers, fries, and two chilled drinks.', 'Combos', 24900, FALSE, 'NON_VEG'),
  ('Masala Fries', 'Golden fries tossed with our signature spice blend.', 'Snacks', 4990, TRUE, 'VEG'),
  ('Mango Cooler', 'Refreshing mango drink served chilled.', 'Drinks', 3990, TRUE, 'VEG')
ON CONFLICT DO NOTHING;

INSERT INTO branches (name, address, lat, lng) VALUES
  ('Tasty Bites MG Road (Sample)', 'M.G. Road, Yellappa Chetty Layout, Shivanchetti Gardens, Bengaluru, Karnataka 560001', 12.972953, 77.617044),
  ('Tasty Bites Indiranagar (Sample)', '100 Feet Road, Indiranagar, Bengaluru, Karnataka 560038', 12.977880, 77.640980)
ON CONFLICT (name) DO NOTHING;
INSERT INTO branch_menu_items (branch_id, menu_item_id)
SELECT b.id, m.id FROM branches b CROSS JOIN menu_items m WHERE b.name LIKE 'Tasty Bites % (Sample)'
ON CONFLICT (branch_id, menu_item_id) DO NOTHING;
UPDATE menu_items m SET is_global = FALSE
WHERE EXISTS (SELECT 1 FROM branch_menu_items bm WHERE bm.menu_item_id = m.id);

INSERT INTO menu_add_ons (menu_item_id, name, price_cents)
SELECT id, 'Extra cheese', 1500 FROM menu_items WHERE name = 'Garden Crunch Burger'
ON CONFLICT DO NOTHING;
INSERT INTO menu_add_ons (menu_item_id, name, price_cents)
SELECT id, 'Extra cheese', 1500 FROM menu_items WHERE name = 'Smoky Chicken Wrap'
ON CONFLICT DO NOTHING;

INSERT INTO offers (code, description, discount_type, discount_value, minimum_subtotal_cents, maximum_discount_cents, ends_at)
VALUES
  ('TASTY100', 'Save ₹100 on orders of ₹499 or more.', 'FIXED', 10000, 49900, NULL, now() + interval '365 days'),
  ('BITE20', 'Save 20% up to ₹150 on orders of ₹299 or more.', 'PERCENT', 20, 29900, 15000, now() + interval '365 days')
ON CONFLICT (code) DO NOTHING;

COMMIT;
