'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const test = require('node:test');
const { createApp } = require('../src/app');
const { loadConfig } = require('../src/config');
const { verifyHmac } = require('../src/services/webhookSignature');

const secret = 'test-webhook-secret';
function harness({ razorpayPayments = [] } = {}) {
  const state = { orderStatus: 'PENDING_PAYMENT', paymentStatus: 'PENDING', paymentId: null, events: new Set(), eventPayments: new Set() };
  const client = { async query(sql, values = []) {
    if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) return { rowCount: 0, rows: [] };
    if (sql.includes('FROM payments p JOIN orders o')) return { rowCount: 1, rows: [{ order_id: '42', status: state.paymentStatus, order_status: state.orderStatus }] };
    if (sql.includes('SELECT o.total_cents,p.amount_cents')) return { rowCount: 1, rows: [{ total_cents: 1500, amount_cents: 1500 }] };
    if (sql.includes('INSERT INTO payment_webhook_events')) {
      const key = `${values[1]}:${values[3]}`;
      if (state.events.has(values[0]) || state.eventPayments.has(key)) return { rowCount: 0, rows: [] };
      state.events.add(values[0]); state.eventPayments.add(key); return { rowCount: 1, rows: [{ event_id: values[0] } ] };
    }
    if (sql.includes("UPDATE payments SET status='PAID'")) { state.paymentStatus = 'PAID'; state.paymentId = values[0]; return { rowCount: 1, rows: [] }; }
    if (sql.includes("UPDATE payments SET status='FAILED'")) { state.paymentStatus = 'FAILED'; return { rowCount: 1, rows: [] }; }
    if (sql.includes("UPDATE orders SET status='CONFIRMED'")) { state.orderStatus = 'CONFIRMED'; return { rowCount: 1, rows: [] }; }
    if (sql.includes('SELECT o.id,o.status,o.customer_phone')) return { rowCount: 1, rows: [{ id: '42', status: state.orderStatus, customer_phone: '1234567890', total_cents: 1500, gateway_order_id: 'order_rzp_42', amount_cents: 1500, payment_status: state.paymentStatus }] };
    if (sql.includes('SELECT status FROM orders WHERE id=$1 FOR UPDATE')) return { rowCount: 1, rows: [{ status: state.orderStatus }] };
    throw new Error(`Unexpected SQL: ${sql}`);
  }, release() {} };
  const pool = { connect: async () => client, query: client.query.bind(client) };
  const config = { NODE_ENV: 'test', PAYMENT_MODE: 'razorpay', RAZORPAY_KEY_ID: 'rzp_test', RAZORPAY_KEY_SECRET: 'rzp_test_secret', PAYMENT_WEBHOOK_SECRET: secret,
    JWT_SECRET: 'unit-test-secret-that-is-long-enough-123', JWT_ISSUER: 'tasty-bites-api', JWT_AUDIENCE: 'tasty-bites-admin', corsOrigins: [], RATE_LIMIT_WINDOW_MS: 60000, RATE_LIMIT_MAX: 100, ORDER_RATE_LIMIT_MAX: 20,
    paymentGateway: { async getOrderPayments() { return { items: razorpayPayments }; } } };
  require('prom-client').register.clear();
  const { app } = createApp({ pool, io: { emit() {} }, config });
  const server = http.createServer(app);
  const ready = new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  async function post(path, body, signature) { await ready; const raw = Buffer.from(JSON.stringify(body)); return fetch(`http://127.0.0.1:${server.address().port}/api${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(signature ? { 'x-razorpay-signature': signature } : {}) }, body: raw }); }
  return { state, server, post };
}

test('webhook HMAC verifies exact raw bytes and rejects invalid signatures', async (t) => {
  const raw = Buffer.from('{ "event":"payment.captured" }');
  const valid = crypto.createHmac('sha256', secret).update(raw).digest('hex');
  assert.equal(verifyHmac(raw, valid, secret), true);
  assert.equal(verifyHmac(Buffer.from('{"event":"payment.captured"}'), valid, secret), false);
  const app = harness(); t.after(() => new Promise((resolve) => app.server.close(resolve)));
  const response = await app.post('/payments/webhook', { event: 'payment.captured' }, '0'.repeat(64));
  assert.equal(response.status, 401);
});

test('duplicate captured webhook confirms once and stale failure cannot roll state back', async (t) => {
  const app = harness(); t.after(() => new Promise((resolve) => app.server.close(resolve)));
  const captured = { id: 'evt_capture_42', event: 'payment.captured', payload: { payment: { entity: { id: 'pay_42', order_id: 'order_rzp_42', status: 'captured' } } } };
  const sign = (body) => crypto.createHmac('sha256', secret).update(JSON.stringify(body)).digest('hex');
  assert.equal((await app.post('/payments/webhook', captured, sign(captured))).status, 200);
  assert.equal((await app.post('/payments/webhook', captured, sign(captured))).status, 200);
  const failed = { id: 'evt_failed_42', event: 'payment.failed', payload: { payment: { entity: { id: 'pay_42', order_id: 'order_rzp_42', status: 'failed' } } } };
  assert.equal((await app.post('/payments/webhook', failed, sign(failed))).status, 200);
  assert.equal(app.state.orderStatus, 'CONFIRMED');
  assert.equal(app.state.events.size, 2);
});

test('Razorpay reconciliation confirms only a matching paid payment', async (t) => {
  const app = harness({ razorpayPayments: [{ id: 'pay_42', order_id: 'order_rzp_42', amount: 1500, currency: 'INR', status: 'captured' }] });
  t.after(() => new Promise((resolve) => app.server.close(resolve)));
  const response = await app.post('/payments/verify', { orderId: '42', customerPhone: '1234567890' });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).status, 'CONFIRMED');
  assert.equal(app.state.orderStatus, 'CONFIRMED');
});

test('production config rejects missing or placeholder payment secrets', () => {
  const env = { NODE_ENV: 'production', DATABASE_URL: 'postgres://localhost/tasty', JWT_SECRET: 'unit-test-secret-that-is-long-enough-123', PAYMENT_WEBHOOK_SECRET: 'real-secret' };
  assert.throws(() => loadConfig(env), /RAZORPAY_KEY_SECRET/);
  assert.throws(() => loadConfig({ ...env, RAZORPAY_KEY_SECRET: 'change-me' }), /placeholder/);
  assert.doesNotThrow(() => loadConfig({ ...env, RAZORPAY_KEY_SECRET: 'razorpay-prod-private-key' }));
});
