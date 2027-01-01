#!/bin/sh
set -eu

: "${APP_DB_USER:?APP_DB_USER is required}"

psql -v ON_ERROR_STOP=1 \
  --username "$POSTGRES_USER" \
  --dbname "$POSTGRES_DB" \
  --set=app_user="$APP_DB_USER" <<'SQL'
GRANT USAGE ON SCHEMA public TO :"app_user";
GRANT SELECT, INSERT, UPDATE ON TABLE menu_items TO :"app_user";
GRANT SELECT ON TABLE menu_add_ons, offers TO :"app_user";
GRANT SELECT, INSERT, UPDATE ON TABLE orders TO :"app_user";
GRANT SELECT, INSERT ON TABLE order_items TO :"app_user";
GRANT SELECT ON TABLE branches TO :"app_user";
GRANT SELECT, INSERT, UPDATE ON TABLE branch_menu_items, payments, deliveries TO :"app_user";
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO :"app_user";
SQL
