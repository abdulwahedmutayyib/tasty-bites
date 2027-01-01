const { test, expect } = require('@playwright/test');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const customerBase = process.env.E2E_CUSTOMER_BASE_URL || 'http://127.0.0.1:8088';
const adminBase = process.env.E2E_ADMIN_BASE_URL || `${customerBase}/admin`;
const apiBase = process.env.E2E_API_BASE_URL || customerBase;
const phone = '+9199' + String(Date.now()).slice(-8);
const recipientPhone = '+9188' + String(Date.now()).slice(-8);
const customerName = `E2E Customer ${Date.now()}`;
const recipientName = 'E2E Recipient';

function envFile() {
  const fs = require('node:fs');
  const values = {};
  for (const line of fs.readFileSync('.env', 'utf8').split(/\r?\n/)) {
    const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (match) values[match[1]] = match[2];
  }
  return values;
}
const env = envFile();
const pgUser = process.env.POSTGRES_USER || env.POSTGRES_USER || 'tasty_bites';
const pgDb = process.env.POSTGRES_DB || env.POSTGRES_DB || 'tasty_bites';
const pgPassword = process.env.POSTGRES_PASSWORD || env.POSTGRES_PASSWORD || '';

function db(sql) {
  return execFileSync('docker', ['compose', 'exec', '-T', '-e', `PGPASSWORD=${pgPassword}`, 'postgres', 'psql',
    '-v', 'ON_ERROR_STOP=1', '-U', pgUser, '-d', pgDb, '-At', '-c', sql],
  { encoding: 'utf8' }).trim();
}
function token(role = 'ADMIN', branchId) {
  const now = Math.floor(Date.now() / 1000);
  const enc = (x) => Buffer.from(JSON.stringify(x)).toString('base64url');
  const head = enc({ alg: 'HS256', typ: 'JWT' });
  const body = enc({ sub: `e2e-${role.toLowerCase()}`, role, ...(branchId ? { branchId: String(branchId) } : {}), iss: env.JWT_ISSUER || 'tasty-bites-api', aud: env.JWT_AUDIENCE || 'tasty-bites-admin', iat: now, exp: now + 3600 });
  const signature = crypto.createHmac('sha256', env.JWT_SECRET).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${signature}`;
}
async function api(path, options = {}) {
  const response = await fetch(`${apiBase}${path}`, { ...options, headers: { 'content-type': 'application/json', ...(options.headers || {}) } });
  const rawBody = await response.text();
  let data = {};
  try { data = rawBody ? JSON.parse(rawBody) : {}; } catch { /* preserve non-JSON response text for diagnostics */ }
  return { response, data, rawBody };
}
async function adminApi(path, adminToken, options = {}) {
  return api(path, { ...options, headers: { authorization: `Bearer ${adminToken}`, ...(options.headers || {}) } });
}
function pin(branch, km) {
  return { customerLat: Number(branch.lat) + km / (Math.PI / 180 * 6371.0088), customerLng: Number(branch.lng) };
}
async function createOrder({ branch, km, recipient = false, supersedesOrderId }) {
  const point = pin(branch, km);
  const home = await api('/api/home');
  const item = home.data.menuItems.find((x) => x.is_available) || home.data.menuItems[0];
  const body = { customerName, customerPhone: phone, branchId: Number(branch.id), ...point,
    customerAddress: 'E2E Test Street, Bengaluru', locationSource: 'MAP_PICK', paymentMethod: 'UPI',
    ...(recipient ? { recipientName, recipientPhone } : {}),
    items: [{ menuItemId: Number(item.id), quantity: 1, addOnIds: [] }],
    ...(supersedesOrderId ? { supersedesOrderId: Number(supersedesOrderId) } : {}) };
  const result = await api('/api/orders', { method: 'POST', body: JSON.stringify(body) });
  expect(result.response.status, `POST /api/orders returned ${result.response.status}; raw body: ${result.rawBody}`).toBe(201);
  return { ...result.data, body, item };
}
function pay(orderId) {
  db(`UPDATE payments SET status='PAID',gateway_payment_id='e2e-pay-${orderId}' WHERE order_id=${Number(orderId)}; UPDATE orders SET status='CONFIRMED' WHERE id=${Number(orderId)} AND status='PENDING_PAYMENT';`);
}
function status(id) { return db(`SELECT status FROM orders WHERE id=${Number(id)}`); }
function deliveryCount(id) { return Number(db(`SELECT count(*) FROM deliveries WHERE order_id=${Number(id)}`)); }
async function digestOrder(id) {
  const result = await api(`/api/orders/${id}/tracking`);
  expect(result.response.status).toBe(200);
  return result.data;
}

test.describe('live Docker Compose journeys', () => {
  test('distance pricing, payment gating, replacement, webhook idempotency and both UIs', async ({ page, context }) => {
    expect(env.JWT_SECRET, 'Set JWT_SECRET in .env').toBeTruthy();
    const branch = JSON.parse(db('SELECT row_to_json(b) FROM (SELECT id,lat,lng FROM branches WHERE is_active ORDER BY id LIMIT 1) b'));
    expect(branch?.id, 'An active branch must be seeded').toBeTruthy();

    // 1.2 km and exactly 2.0 km are included and cannot book Rapido.
    let nearOrder;
    for (const km of [1.2, 2.0]) {
      const order = await createOrder({ branch, km });
      const o = order?.order ?? order;
      if (km === 1.2) nearOrder = order;
      const orderPayload = JSON.stringify(order, null, 2);
      expect(o.id, orderPayload).toBeTruthy();
      expect(o.status, orderPayload).toBe('PENDING_PAYMENT');
      expect(Number(order.distance_km), orderPayload).toBeCloseTo(km, 1);
      if (km <= 2) {
        expect(Number(order.extra_ride_fare_cents), orderPayload).toBe(0);
        expect(order.delivery_mode, orderPayload).toBe('FREE_LOCAL');
      } else {
        expect(Number(order.extra_ride_fare_cents), orderPayload).toBeGreaterThan(0);
        expect(order.delivery_mode, orderPayload).toBe('RAPIDO');
      }
      const adminToken = token('ADMIN');
      const moved = await adminApi(`/api/admin/orders/${o.id}/status`, adminToken, { method: 'PATCH', body: JSON.stringify({ status: 'CONFIRMED' }) });
      expect(moved.response.status).toBe(409);
      expect(deliveryCount(o.id)).toBe(0);
      pay(o.id);
      for (const next of ['PREPARING', 'READY_FOR_PICKUP']) {
        const advance = await adminApi(`/api/admin/orders/${o.id}/status`, adminToken, { method: 'PATCH', body: JSON.stringify({ status: next }) });
        expect(advance.response.status, JSON.stringify(advance.data)).toBe(200);
      }
      expect(deliveryCount(o.id)).toBe(0);
    }

    // Pending checkout stays in Cart and is excluded from Orders.
    await page.goto(customerBase);
    await page.evaluate(({ order, item }) => {
      const o = order?.order ?? order;
      localStorage.setItem('tasty-cart', JSON.stringify([{ key: 'e2e-cart-line', item, addons: [], quantity: 1 }]));
      localStorage.setItem('tasty-pending-order', JSON.stringify({ order: { ...o, status: 'PENDING_PAYMENT', delivery_mode: order.delivery_mode, extra_ride_fare_cents: 0 }, customerPhone: '+919900000000', details: {} }));
    }, { order: nearOrder, item: nearOrder.item });
    await page.reload();
    await page.getByRole('button', { name: 'Orders' }).click();
    await expect(page.getByText(/Pending payments stay in your cart/)).toBeVisible();
    await page.getByRole('button', { name: 'Close orders' }).click();
    await page.getByRole('button', { name: 'Open cart' }).click();
    await expect(page.getByText(/Pending Payment · Items saved in Cart/)).toBeVisible();

    // 4.5 km for another recipient, replacement on changed pin, then one booking.
    const stale = await createOrder({ branch, km: 4.2 });
    const staleOrder = stale?.order ?? stale;
    const far = await createOrder({ branch, km: 4.5, recipient: true, supersedesOrderId: staleOrder.id });
    const farOrder = far?.order ?? far;
    expect(status(staleOrder.id)).toBe('CANCELLED');
    expect(Number(far.distance_km)).toBeCloseTo(4.5, 1);
    expect(far.delivery_mode).toBe('RAPIDO');
    expect(Number(far.extra_ride_fare_cents)).toBe(Math.ceil((Number(far.distance_km) - 2) * 2500));
    expect(Number(far.total_cents)).toBe(Number(far.subtotal_cents) - Number(far.discount_cents) + Number(far.base_delivery_fee_cents) + Number(far.extra_ride_fare_cents));
    let tracking = await digestOrder(farOrder.id);
    expect(tracking.recipientName).toBe(recipientName);
    expect(tracking.recipientPhone).toBe(recipientPhone);
    expect(tracking.locationSource).toBe('MAP_PICK');
    expect(db(`SELECT customer_name || '|' || customer_phone FROM orders WHERE id=${Number(farOrder.id)}`)).toBe(`${customerName}|${phone}`);
    pay(farOrder.id);
    expect((await api('/api/payments/verify', { method: 'POST', body: JSON.stringify({ orderId: String(farOrder.id), customerPhone: phone }) })).data.confirmed).toBe(true);
    await page.goto(customerBase);
    await page.evaluate((order) => localStorage.setItem('tasty-orders', JSON.stringify([order])), { id: farOrder.id, status: 'CONFIRMED', delivery_mode: far.delivery_mode, extra_ride_fare_cents: Number(far.extra_ride_fare_cents) });
    await page.reload();
    await page.getByRole('button', { name: 'Orders' }).click();
    await expect(page.getByText('Confirmed / Ordered', { exact: true })).toBeVisible();
    const adminToken = token('ADMIN');
    for (const next of ['PREPARING', 'READY_FOR_PICKUP']) {
      const result = await adminApi(`/api/admin/orders/${farOrder.id}/status`, adminToken, { method: 'PATCH', body: JSON.stringify({ status: next }) });
      expect(result.response.status, JSON.stringify(result.data)).toBe(200);
    }
    expect(deliveryCount(farOrder.id)).toBe(1);
    const booking = JSON.parse(db(`SELECT row_to_json(d) FROM (SELECT external_booking_id FROM deliveries WHERE order_id=${Number(farOrder.id)}) d`)).external_booking_id;
    const secret = env.RAPIDO_WEBHOOK_SECRET || '';
    expect(secret, 'Set RAPIDO_WEBHOOK_SECRET in .env for signed webhook E2E').toBeTruthy();
    const event = { eventId: `e2e-delivered-${farOrder.id}`, bookingId: booking, status: 'DELIVERED' };
    const raw = Buffer.from(JSON.stringify(event));
    const sign = crypto.createHmac('sha256', secret).update(raw).digest('hex');
    const bad = await api('/api/webhooks/rapido', { method: 'POST', body: raw, headers: { 'content-type': 'application/json', 'x-rapido-signature': '0'.repeat(64) } });
    expect(bad.response.status).toBe(401);
    const delivered = await api('/api/webhooks/rapido', { method: 'POST', body: raw, headers: { 'content-type': 'application/json', 'x-rapido-signature': sign } });
    expect(delivered.response.status).toBe(200);
    expect(status(farOrder.id)).toBe('DELIVERED');
    expect(db(`SELECT delivered_at IS NOT NULL FROM orders WHERE id=${Number(farOrder.id)}`)).toBe('t');
    const duplicate = await api('/api/webhooks/rapido', { method: 'POST', body: raw, headers: { 'content-type': 'application/json', 'x-rapido-signature': sign } });
    expect(duplicate.data.duplicate).toBe(true);
    const staleEvent = { eventId: `e2e-stale-${farOrder.id}`, bookingId: booking, status: 'PICKED_UP' };
    const staleRaw = Buffer.from(JSON.stringify(staleEvent));
    const staleResult = await api('/api/webhooks/rapido', { method: 'POST', body: staleRaw, headers: { 'content-type': 'application/json', 'x-rapido-signature': crypto.createHmac('sha256', secret).update(staleRaw).digest('hex') } });
    expect(staleResult.response.status).toBe(200);
    expect(status(farOrder.id)).toBe('DELIVERED');
    const sync = await adminApi(`/api/admin/orders/${farOrder.id}/delivery/reconcile`, adminToken, { method: 'POST', body: '{}' });
    expect(sync.response.status).toBe(200);
    expect(status(farOrder.id)).toBe('DELIVERED');

    // Role guards and admin order payload expose the server-calculated fields.
    expect((await api('/api/admin/orders')).response.status).toBe(401);
    const customerToken = token('CUSTOMER');
    expect((await adminApi('/api/admin/orders', customerToken)).response.status).toBe(403);
    const branchToken = token('BRANCH_ADMIN', branch.id);
    const branchOrders = await adminApi('/api/admin/orders', branchToken);
    expect(branchOrders.response.status).toBe(200);
    expect(branchOrders.data.orders.some((row) => String(row.id) === String(farOrder.id))).toBe(true);
    expect((await adminApi('/api/admin/insights/master', branchToken)).response.status).toBe(403);
    const adminOrders = await adminApi('/api/admin/orders', adminToken);
    const adminOrder = adminOrders.data.orders.find((row) => String(row.id) === String(farOrder.id));
    expect(adminOrder).toMatchObject({ recipient_name: recipientName, recipient_phone: recipientPhone, location_source: 'MAP_PICK' });
    expect(Number(adminOrder.distance_km)).toBeCloseTo(4.5, 1);
    expect(Number(adminOrder.extra_ride_fare_cents)).toBe(Number(far.extra_ride_fare_cents));

    // Real pages consume the same live status. Customer tracker hydrates locally;
    // admin board is authenticated with a locally signed test token.
    await page.goto(customerBase);
    await page.evaluate((order) => localStorage.setItem('tasty-orders', JSON.stringify([order])), { id: farOrder.id, status: 'READY_FOR_PICKUP', delivery_mode: far.delivery_mode, extra_ride_fare_cents: Number(far.extra_ride_fare_cents) });
    await page.reload();
    await page.getByRole('button', { name: 'Orders' }).click();
    await expect(page.getByText('DELIVERED', { exact: true })).toBeVisible();
    await context.clearCookies();
    await page.goto(adminBase);
    await page.evaluate((adminToken) => sessionStorage.setItem('tasty-admin-token', adminToken), adminToken);
    await page.reload();
    await page.getByRole('button', { name: /Kitchen board/ }).click();
    await expect(page.getByText(`Order #${farOrder.id} · DELIVERED`)).toBeVisible();
    await expect(page.getByText(`Recipient: ${recipientName} - ${recipientPhone} - MAP_PICK`)).toBeVisible();
  });
});

test.afterAll(() => {
  try { db(`DELETE FROM orders WHERE customer_phone='${phone}'`); } catch { /* retain primary test failure if compose was stopped */ }
});
