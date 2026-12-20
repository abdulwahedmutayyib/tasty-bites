BEGIN;

CREATE TABLE IF NOT EXISTS users (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'CUSTOMER' CHECK (role IN ('CUSTOMER', 'ADMIN')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS menu_items (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL CHECK (category IN ('Combos', 'Burgers & Wraps', 'Snacks', 'Drinks')),
  price_cents INTEGER NOT NULL CHECK (price_cents >= 0),
  is_vegetarian BOOLEAN NOT NULL DEFAULT TRUE,
  is_available BOOLEAN NOT NULL DEFAULT TRUE,
  image_url TEXT,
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
  discount_type TEXT NOT NULL CHECK (discount_type IN ('FIXED', 'PERCENT')),
  discount_value INTEGER NOT NULL CHECK (discount_value > 0),
  minimum_subtotal_cents INTEGER NOT NULL DEFAULT 0 CHECK (minimum_subtotal_cents >= 0),
  maximum_discount_cents INTEGER CHECK (maximum_discount_cents IS NULL OR maximum_discount_cents >= 0),
  starts_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ends_at TIMESTAMPTZ,
  is_active BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS orders (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  customer_name TEXT NOT NULL,
  customer_phone TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PLACED' CHECK (status IN ('PLACED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED')),
  promo_code TEXT REFERENCES offers(code),
  subtotal_cents INTEGER NOT NULL CHECK (subtotal_cents >= 0),
  discount_cents INTEGER NOT NULL DEFAULT 0 CHECK (discount_cents >= 0),
  total_cents INTEGER NOT NULL CHECK (total_cents >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (total_cents = subtotal_cents - discount_cents)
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

INSERT INTO menu_items (name, description, category, price_cents, is_vegetarian)
VALUES
  ('Garden Crunch Burger', 'Crispy veggie patty, lettuce, tomato, and house sauce.', 'Burgers & Wraps', 8990, TRUE),
  ('Smoky Chicken Wrap', 'Grilled chicken, crunchy slaw, and smoky mayo.', 'Burgers & Wraps', 10900, FALSE),
  ('Family Feast Combo', 'Two burgers, fries, and two chilled drinks.', 'Combos', 24900, FALSE),
  ('Masala Fries', 'Golden fries tossed with our signature spice blend.', 'Snacks', 4990, TRUE),
  ('Mango Cooler', 'Refreshing mango drink served chilled.', 'Drinks', 3990, TRUE)
ON CONFLICT DO NOTHING;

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
