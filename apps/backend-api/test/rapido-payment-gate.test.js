'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');
const jwt = require('jsonwebtoken');
const { createApp } = require('../src/app');

function harness({ status, paid, distanceKm = 2.5 }) {
  const state = {
    order: { id: '41', status, branch_id: '1', delivery_mode: 'RAPIDO', customer_lat: 12.98, customer_lng: 77.64, customer_address: 'Customer address', distance_km: String(distanceKm), updated_at: new Date().toISOString(), branch_lat: 12.97, branch_lng: 77.61, branch_address: 'Store address' },
    paid,
    deliveries: [],
    bookings: 0
  };
  const client = {
    async query(sql, values = []) {
      if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) return { rowCount: 0, rows: [] };
      if (sql.includes('SELECT o.*,b.lat')) return { rowCount: 1, rows: [{ ...state.order }] };
      if (sql.includes('FROM payments WHERE order_id=$1')) return { rowCount: state.paid ? 1 : 0, rows: state.paid ? [{ '?column?': 1 }] : [] };
      if (sql.includes('SELECT id FROM deliveries')) return { rowCount: state.deliveries.length, rows: state.deliveries.map((delivery) => ({ id: delivery.id })) };
      if (sql.includes('SELECT external_booking_id FROM deliveries')) return { rowCount: state.deliveries.length, rows: state.deliveries.map((delivery) => ({ external_booking_id: delivery.externalBookingId })) };
      if (sql.includes('INSERT INTO deliveries')) {
        state.deliveries.push({ id: 'delivery-1', externalBookingId: values[2], status: values[6] });
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes('UPDATE orders SET status=$1')) {
        state.order.status = values[0];
        state.order.updated_at = new Date().toISOString();
        return { rowCount: 1, rows: [{ id: state.order.id, status: state.order.status, updated_at: state.order.updated_at }] };
      }
      if (sql.includes('UPDATE deliveries SET status=$1')) {
        for (const delivery of state.deliveries) delivery.status = values[0];
        return { rowCount: state.deliveries.length, rows: [] };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    },
    release() {}
  };
  const pool = { connect: async () => client, query: client.query.bind(client) };
  const config = {
    JWT_SECRET: 'unit-test-secret-that-is-long-enough-123', JWT_ISSUER: 'tasty-bites-api', JWT_AUDIENCE: 'tasty-bites-admin',
    corsOrigins: [], RATE_LIMIT_WINDOW_MS: 60000, RATE_LIMIT_MAX: 100, ORDER_RATE_LIMIT_MAX: 20,
    DELIVERY_PROVIDER: 'rapido',
    RAPIDO_WEBHOOK_SECRET: 'local-rapido-webhook-secret',
    deliveryProvider: {
      async createBooking() { state.bookings += 1; return { externalBookingId: `rapido-${state.bookings}`, status: 'CREATED' }; },
      async cancelBooking() { return { status: 'CANCELLED' }; }
    }
  };
  require('prom-client').register.clear();
  const { app } = createApp({ pool, io: { emit() {} }, config });
  const server = http.createServer(app);
  const ready = new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const token = jwt.sign({ role: 'BRANCH_ADMIN', branchId: '1' }, config.JWT_SECRET, { subject: 'branch-admin-1', issuer: config.JWT_ISSUER, audience: config.JWT_AUDIENCE });
  async function update(status) {
    await ready;
    return fetch(`http://127.0.0.1:${server.address().port}/api/admin/orders/41/status`, {
      method: 'PATCH', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ status })
    });
  }
  return { state, server, update };
}

test('unpaid PENDING_PAYMENT Rapido order cannot reach READY_FOR_PICKUP or book a rider', async (t) => {
  const app = harness({ status: 'PENDING_PAYMENT', paid: false });
  t.after(() => new Promise((resolve) => app.server.close(resolve)));
  const response = await app.update('READY_FOR_PICKUP');
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error.code, 'PAYMENT_REQUIRED');
  assert.equal(app.state.bookings, 0);
  assert.equal(app.state.order.status, 'PENDING_PAYMENT');
});

test('paid confirmed Rapido order books once on READY_FOR_PICKUP and repeated requests do not duplicate it', async (t) => {
  const app = harness({ status: 'CONFIRMED', paid: true });
  t.after(() => new Promise((resolve) => app.server.close(resolve)));
  assert.equal((await app.update('PREPARING')).status, 200);
  assert.equal((await app.update('READY_FOR_PICKUP')).status, 200);
  assert.equal(app.state.bookings, 1);
  assert.equal(app.state.deliveries.length, 1);
  assert.equal((await app.update('READY_FOR_PICKUP')).status, 200);
  assert.equal(app.state.bookings, 1);
  assert.equal(app.state.deliveries.length, 1);
});

test('an order at exactly 2 km never books Rapido', async (t) => {
  const app = harness({ status: 'CONFIRMED', paid: true, distanceKm: 2 });
  t.after(() => new Promise((resolve) => app.server.close(resolve)));
  assert.equal((await app.update('PREPARING')).status, 200);
  assert.equal((await app.update('READY_FOR_PICKUP')).status, 200);
  assert.equal(app.state.bookings, 0);
  assert.equal(app.state.deliveries.length, 0);
});

test('Rapido webhook rejects a bad raw-body signature', async (t) => {
  const app = harness({ status: 'READY_FOR_PICKUP', paid: true });
  t.after(() => new Promise((resolve) => app.server.close(resolve)));
  await new Promise((resolve) => app.server.listening ? resolve() : app.server.once('listening', resolve));
  const response = await fetch(`http://127.0.0.1:${app.server.address().port}/api/webhooks/rapido`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-rapido-signature': '00'.repeat(32) },
    body: JSON.stringify({ externalBookingId: 'rapido-existing', status: 'DELIVERED' })
  });
  assert.equal(response.status, 401);
});
