# Backend API schema deployment

New local Compose databases initialize from `schema.sql`. Existing PostgreSQL volumes must receive additive SQL migrations before deploying the corresponding API image. Keep the existing rows and run migrations as the database owner with the least-privilege application role supplied only for grants:

```sh
docker compose exec -T postgres sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v app_user="$APP_DB_USER" -f /migrations/20261221_multi_branch_platform.sql'
```

For another PostgreSQL host, run `psql -v app_user="$APP_DB_USER" -f migrations/20261221_multi_branch_platform.sql` with the owner connection. The migration is additive, repeatable, and grants the application role only the table operations needed by the API. Back up the database using the normal production procedure before applying schema changes.

For an existing volume, apply the menu visibility migration before deploying the updated API:

```sh
docker compose exec -T postgres sh -c 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -f /migrations/20261228_global_menu_visibility.sql'
```

Before deploying the payment webhook idempotency update, apply its additive migration with the application role supplied for table grants:

```sh
docker compose exec -T postgres sh -c 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v app_user="$APP_DB_USER" -f /migrations/20261229_payment_webhook_idempotency.sql'
```

The two seeded Bengaluru branch coordinates are example storefront anchors near MG Road and Indiranagar. Replace their names, addresses, and coordinates with verified Tasty Bites premises before accepting real orders.
