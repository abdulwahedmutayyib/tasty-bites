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
