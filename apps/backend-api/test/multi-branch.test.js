'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { haversineKm, deliveryQuote } = require('../src/services/orders');
const { createDeliveryProvider } = require('../src/services/deliveryProvider');
const { createHmac } = require('node:crypto');
const { verifyHmac } = require('../src/services/webhookSignature');
const { createApp } = require('../src/app');
const jwt = require('jsonwebtoken');
const http = require('node:http');

test('distance pricing keeps 1.9 and 2.0 km free and charges Rapido at 2.1 km', () => {
  const origin = { lat: 0, lng: 0 };
  const point = (km) => ({ lat: km / (6371.0088 * Math.PI / 180), lng: 0 });
  for (const distance of [1.9, 2.0, 2.1]) {
    const measured = haversineKm(origin.lat, origin.lng, point(distance).lat, point(distance).lng);
    const quote = deliveryQuote(measured, 2500);
    const isFree = distance <= 2;
    assert.deepEqual(quote, {
      deliveryMode: isFree ? 'FREE_LOCAL' : 'RAPIDO',
      deliveryFeeCents: 0,
      baseDeliveryFeeCents: 0,
      extraRideFareCents: isFree ? 0 : Math.ceil((measured - 2) * 2500),
      billableKm: isFree ? 0 : Math.max(0, measured - 2)
    });
  }
});

test('mock delivery adapter creates a booking with safe tracking metadata', async () => {
  const adapter = createDeliveryProvider();
  const booking = await adapter.createBooking({ pickup: { lat: 1, lng: 2, address: 'Store' }, drop: { lat: 3, lng: 4, address: 'Home' } });
  assert.match(booking.externalBookingId, /^mock-[0-9a-f-]{36}$/);
  assert.equal(booking.status, 'CREATED');
  assert.equal((await adapter.cancelBooking(booking.externalBookingId)).status, 'CANCELLED');
});

test('payment webhook signature verifies exact bytes and rejects altered payloads', () => {
  const body = Buffer.from('{"orderId":7,"status":"PAID"}');
  const signature = createHmac('sha256', 'test-secret').update(body).digest('hex');
  assert.equal(verifyHmac(body, signature, 'test-secret'), true);
  assert.equal(verifyHmac(Buffer.from(`${body.toString()} `), signature, 'test-secret'), false);
  assert.equal(verifyHmac(body, 'not-a-signature', 'test-secret'), false);
});

test('master and branch insights enforce JWT role scope', async (t) => {
  const config = { JWT_SECRET: 'unit-test-secret-that-is-long-enough-123', JWT_ISSUER: 'tasty-bites-api', JWT_AUDIENCE: 'tasty-bites-admin', corsOrigins: [], RATE_LIMIT_WINDOW_MS: 60000, RATE_LIMIT_MAX: 100, ORDER_RATE_LIMIT_MAX: 20, PAYMENT_MODE: 'mock', DELIVERY_PROVIDER: 'mock' };
  const pool = { async query(sql) {
    if (sql.includes('SELECT COALESCE(sum(total_cents)')) return { rows: [{ revenue_cents: '1000', order_count: 1, average_order_value_cents: '1000' }] };
    if (sql.includes('SELECT oi.menu_item_id')) return { rows: [] };
    if (sql.includes('SELECT delivery_mode')) return { rows: [] };
    if (sql.includes('SELECT status, count')) return { rows: [] };
    if (sql.includes('SELECT b.id,b.name')) return { rows: [{ id: 1, name: 'Store One', revenue_cents: '1000', order_count: 1, average_order_value_cents: '1000' }] };
    throw new Error(`Unexpected insights query: ${sql}`);
  } };
  const { app } = createApp({ pool, io: { emit() {} }, config, menuImageStorage: { store() {}, remove() {} } });
  const server = http.createServer(app); await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const token = (role, branchId) => jwt.sign({ sub: 'admin', role, branchId }, config.JWT_SECRET, { issuer: config.JWT_ISSUER, audience: config.JWT_AUDIENCE, expiresIn: '10m' });
  async function get(path, auth) { return fetch(`${base}${path}`, { headers: { Authorization: `Bearer ${auth}` } }); }
  assert.equal((await get('/api/admin/insights/master', token('ADMIN'))).status, 200);
  assert.equal((await get('/api/admin/branches/2/insights', token('ADMIN'))).status, 200);
  assert.equal((await get('/api/admin/insights/master', token('BRANCH_ADMIN', 1))).status, 403);
  assert.equal((await get('/api/admin/branches/2/insights', token('BRANCH_ADMIN', 1))).status, 403);
  assert.equal((await get('/api/admin/branches/1/insights', token('BRANCH_ADMIN', 1))).status, 200);
});

test('branch status listing and updates are scoped for branch admins and open to admins', async (t) => {
  const config = { JWT_SECRET: 'unit-test-secret-that-is-long-enough-123', JWT_ISSUER: 'tasty-bites-api', JWT_AUDIENCE: 'tasty-bites-admin', corsOrigins: [], RATE_LIMIT_WINDOW_MS: 60000, RATE_LIMIT_MAX: 100, ORDER_RATE_LIMIT_MAX: 20, PAYMENT_MODE: 'mock', DELIVERY_PROVIDER: 'mock' };
  const branches = [{ id: 1, name: 'Store One', is_active: true }, { id: 2, name: 'Store Two', is_active: false }];
  const pool = { async query(sql, values = []) {
    if (sql.includes('SELECT id,name,is_active FROM branches WHERE id=$1')) return { rows: branches.filter((branch) => branch.id === Number(values[0])) };
    if (sql.includes('SELECT id,name,is_active FROM branches ORDER BY name')) return { rows: branches };
    if (sql.includes('UPDATE branches SET is_active=$1')) {
      const branch = branches.find((row) => row.id === Number(values[1]));
      if (!branch) return { rows: [], rowCount: 0 };
      branch.is_active = values[0];
      return { rows: [branch], rowCount: 1 };
    }
    throw new Error(`Unexpected branch status query: ${sql}`);
  } };
  const { app } = createApp({ pool, io: { emit() {} }, config, menuImageStorage: { store() {}, remove() {} } });
  const server = http.createServer(app); await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const token = (role, branchId) => jwt.sign({ sub: 'admin', role, branchId }, config.JWT_SECRET, { issuer: config.JWT_ISSUER, audience: config.JWT_AUDIENCE, expiresIn: '10m' });
  async function request(path, auth, options = {}) { return fetch(`${base}${path}`, { ...options, headers: { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json', ...options.headers } }); }

  const scoped = await request('/api/admin/branches', token('BRANCH_ADMIN', 1));
  assert.deepEqual((await scoped.json()).branches.map((branch) => branch.id), [1]);
  assert.equal((await request('/api/admin/branches/1/status', token('BRANCH_ADMIN', 1), { method: 'PATCH', body: JSON.stringify({ isActive: false }) })).status, 200);
  assert.equal((await request('/api/admin/branches/2/status', token('BRANCH_ADMIN', 1), { method: 'PATCH', body: JSON.stringify({ isActive: true }) })).status, 403);

  const all = await request('/api/admin/branches', token('ADMIN'));
  assert.deepEqual((await all.json()).branches.map((branch) => branch.id), [1, 2]);
  assert.equal((await request('/api/admin/branches/2/status', token('ADMIN'), { method: 'PATCH', body: JSON.stringify({ isActive: true }) })).status, 200);
});
