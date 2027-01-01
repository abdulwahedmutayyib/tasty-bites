# Tasty Bites

Tasty Bites is a food ordering platform. This repository is being delivered in five reviewed batches; Batch 1 provides the security-conscious backend API and local configuration baseline.

## Batch 1: Backend API

Requirements: Node.js 20+, npm, PostgreSQL 15+, and Redis 7+. From `apps/backend-api`:

1. Copy the repository `.env.example` to `.env` and set a unique random `JWT_SECRET` (at least 32 bytes). Never commit `.env`.
2. Create a PostgreSQL database and apply `apps/backend-api/schema.sql` using a database role limited to this application's database.
3. Run `pnpm install --frozen-lockfile` and `pnpm start`.

The API listens on port 4000 by default. `GET /health` reports database readiness. `GET /metrics` exposes Prometheus metrics. `GET /api/home` returns active menu items and offers. Order and promo routes validate strict request schemas and compute prices on the server. Admin routes require a JWT issued by a trusted identity provider with `iss`, `aud`, `sub`, and `role: "ADMIN"` claims. This batch deliberately does not create a default admin account or expose a token-minting route.

Set `CORS_ORIGINS` to a comma-separated exact origin allowlist. The development defaults are local frontend origins only. Use TLS at the deployment ingress, a managed secret store for credentials, and a least-privilege database account. Redis is configured for the service stack and future shared rate limiting; API rate limits in this batch are process-local.

## API routes

- `GET /api/home`
- `POST /api/offers/apply` with `{ "code": "TASTY100", "subtotal": 250 }`
- `POST /api/orders` with `{ "customerName": "Asha", "customerPhone": "9876543210", "items": [{ "menuItemId": 1, "quantity": 2, "addOnIds": [] }], "promoCode": "BITE20" }`
- `GET /api/admin/orders` (Bearer JWT, `ADMIN` role)
- `PATCH /api/admin/orders/:id/status` (Bearer JWT, `ADMIN` role) with `{ "status": "PREPARING" }`

Order creation accepts menu item and add-on identifiers only; the API fetches current prices and calculates discounts in a transaction. There is no client-supplied price or total field.

## Development

Install and launch the backend:

```sh
cd apps/backend-api
pnpm install --frozen-lockfile
pnpm start
```

Set `DATABASE_URL`, `CORS_ORIGINS`, and `JWT_SECRET` in the environment before running. `schema.sql` includes sample menu and offer data; sample data contains no credentials.

## Local container stack (Batch 3)

Copy `.env.example` to `.env`, replace every `replace-with-a-random-password` value and `JWT_SECRET` with unique generated secrets, then run:

```sh
docker compose up --build -d postgres redis backend-api customer-web admin-panel nginx
docker compose up -d prometheus grafana
```

The customer site and admin panel are served through `http://localhost:8088` and `http://localhost:8088/admin/`. Prometheus is bound to `http://localhost:9090`, and Grafana to `http://localhost:3002`; all host bindings default to loopback. PostgreSQL and Redis have no published host ports. The API connects with the restricted `APP_DB_USER`, not the PostgreSQL bootstrap superuser. The schema is initialized when the database volume is first created. To start with a fresh local database, stop the stack and remove its `postgres_data` volume.

### Playwright end-to-end tests

The E2E suite targets the running Compose services through NGINX and queries PostgreSQL with `docker compose exec`; it does not start a separate test server or publish database ports. Set a non-empty `RAPIDO_WEBHOOK_SECRET` in `.env` so the suite can sign its mock webhook, then build and start the full application stack:

```sh
docker compose up --build -d postgres redis backend-api customer-web admin-panel nginx
npm install
npx playwright install chromium
npm run test:e2e
```

Override the public base URLs when the stack uses different hostnames or ports:

```sh
E2E_CUSTOMER_BASE_URL=http://127.0.0.1:8088 \
E2E_ADMIN_BASE_URL=http://127.0.0.1:8088/admin/ \
E2E_API_BASE_URL=http://127.0.0.1:8088 \
npm run test:e2e
```

The suite reads `JWT_SECRET`, `JWT_ISSUER`, `JWT_AUDIENCE`, and `RAPIDO_WEBHOOK_SECRET` from the root `.env`. It creates uniquely identified orders and removes their rows after the run. Docker must be available to the test process. `npm run test:all` runs E2E first, followed by the existing backend and customer-web Node test suites.

Menu photos are stored in the persistent `menu_uploads` volume. For a database created before the image feature, apply the included additive migration once with `docker compose exec postgres sh -c 'psql -v ON_ERROR_STOP=1 -v app_user="$APP_DB_USER" -U "$POSTGRES_USER" -d "$POSTGRES_DB" -f /migrations/20261220_add_menu_item_image_url.sql'` before starting the updated API.

Admins can upload a JPEG, PNG or WebP at `POST /api/admin/menu/:id/image` using a multipart field named `image`, or set an HTTP(S) `imageUrl` when creating an item with `POST /api/admin/menu`. Local uploads are limited to 5 MB and are exposed as immutable `/uploads/menu/<uuid>.<ext>` URLs. The API storage adapter uses `UPLOAD_DIR` and `UPLOAD_PUBLIC_BASE_URL`; `.env.example` contains placeholders for a future AWS S3 adapter, which should use an IAM role or the AWS SDK credential chain rather than committed keys.

To verify against a running local stack, set `MENU_IMAGE_TEST_ADMIN_TOKEN` to a valid admin JWT and `MENU_IMAGE_TEST_ITEM_ID` to an existing item, then run `pnpm check:image-upload` from `apps/backend-api`. The script targets loopback only and checks unauthorized, invalid-type, oversized, stored-image and database URL behavior.

Kubernetes Kustomize manifests are in `k8s/`; they route API, WebSocket, admin, customer and upload paths through NGINX Ingress and provision a persistent menu image PVC. PostgreSQL and Redis use TLS-enabled URLs stored in Ansible Vault. See [k8s/README.md](k8s/README.md) for validation, storage and hostname setup.

Set `CUSTOMER_API_BASE_URL` and `ADMIN_API_BASE_URL` before building only when serving a frontend separately from the same-origin Nginx proxy. These are public URLs and must not contain credentials.

GitLab CI expects its standard protected registry variables plus protected deployment variables `KUBECONFIG_CONTENT`, `ANSIBLE_INVENTORY_CONTENT`, `ANSIBLE_VAULT_FILE` (a GitLab file-type variable containing an Ansible Vault-encrypted `vault.yml`) and `ANSIBLE_VAULT_PASSWORD_FILE` (a file-type variable containing the vault password). Production deployment is available only on protected semantic-version tags and requires manual approval.
