'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { dispatchOrder, applyProviderWebhook } = require('../src/services/deliveryDispatch');
const { createDeliveryProvider } = require('../src/services/deliveryProvider');

function harness(orderOverrides = {}) {
  const state = {
    order: { id: '81', delivery_mode: 'RAPIDO', distance_km: '2.500000', delivery_provider: null, external_delivery_id: null, delivery_status: null, attention_required: false, customer_lat: 12.98, customer_lng: 77.64, customer_address: 'Customer address', branch_lat: 12.97, branch_lng: 77.61, branch_address: 'Store address', status: 'READY_FOR_PICKUP', ...orderOverrides },
    attempts: [], deliveries: [], events: new Set(), nextAttempt: 1, externalCalls: [], cancelled: []
  };
  async function query(sql, values = []) {
    if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(sql)) return { rows: [], rowCount: 0 };
    if (sql.includes('pg_advisory_lock') || sql.includes('pg_advisory_unlock')) return { rows: [], rowCount: 1 };
    if (sql.includes('FROM orders o LEFT JOIN branches')) return { rows: [{ ...state.order }], rowCount: 1 };
    if (sql.includes('SELECT provider,status FROM delivery_attempts')) return { rows: state.attempts.slice().reverse().map(({ provider, status }) => ({ provider, status })), rowCount: state.attempts.length };
    if (sql.includes('INSERT INTO delivery_attempts')) {
      while (state.attempts.some((attempt) => attempt.id === String(state.nextAttempt))) state.nextAttempt += 1;
      const attempt = { id: String(state.nextAttempt++), order_id: values[0], provider: values[1], status: 'REQUESTED', external_delivery_id: null };
      state.attempts.push(attempt); return { rows: [{ id: attempt.id }], rowCount: 1 };
    }
    if (sql.includes('FROM delivery_attempts a JOIN orders o')) {
      const attempt = state.attempts.find((row) => row.provider === values[0] && row.external_delivery_id === values[1]);
      return attempt ? { rows: [{ attempt_id: attempt.id, order_id: attempt.order_id, attempt_status: attempt.status, order_status: state.order.status, delivery_provider: state.order.delivery_provider, external_delivery_id: state.order.external_delivery_id, delivery_mode: state.order.delivery_mode, distance_km: state.order.distance_km }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (sql.includes('INSERT INTO delivery_webhook_events')) {
      const key = `${values[1]}|${values[2]}|${values[3]}`;
      if (state.events.has(key)) return { rows: [], rowCount: 0 };
      state.events.add(key); return { rows: [{ event_id: values[0] }], rowCount: 1 };
    }
    if (sql.includes('UPDATE orders SET delivery_provider=$1')) {
      if (state.order.delivery_provider !== null || !['READY_FOR_PICKUP','OUT_FOR_DELIVERY'].includes(state.order.status)) return { rows: [], rowCount: 0 };
      state.order.delivery_provider = values[0]; state.order.external_delivery_id = values[1]; state.order.delivery_status = 'ASSIGNED'; state.order.attention_required = false;
      return { rows: [{ id: state.order.id }], rowCount: 1 };
    }
    if (sql.includes('UPDATE orders SET delivery_provider=\'SELF\'')) {
      if (state.order.delivery_provider === null) Object.assign(state.order, { delivery_provider: 'SELF', external_delivery_id: null, delivery_status: 'SELF', attention_required: false });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('UPDATE orders SET delivery_status=\'REQUESTED\'')) { state.order.delivery_status = 'REQUESTED'; return { rows: [], rowCount: 1 }; }
    if (sql.includes('UPDATE orders SET attention_required=TRUE')) { state.order.attention_required = true; state.order.delivery_status = 'FAILED'; return { rows: [], rowCount: 1 }; }
    if (sql.includes('UPDATE delivery_attempts SET status=$1')) {
      const attempt = state.attempts.find((row) => row.id === String(values[3] ?? values[1]));
      if (attempt) {
        attempt.status = values[0];
        if (values.length > 2 && values[2]) attempt.external_delivery_id = values[2];
        attempt.error_message = values[1] === attempt.order_id ? null : values[1];
      }
      return { rows: [], rowCount: attempt ? 1 : 0 };
    }
    if (sql.includes("UPDATE delivery_attempts SET status='ASSIGNED'")) {
      const attempt = state.attempts.find((row) => row.id === String(values[0])); if (attempt) attempt.status = 'ASSIGNED'; return { rows: [], rowCount: attempt ? 1 : 0 };
    }
    if (sql.includes("UPDATE delivery_attempts SET status='CANCELLED'")) {
      const attempt = state.attempts.find((row) => row.id === String(values[0])); if (attempt) attempt.status = 'CANCELLED'; return { rows: [], rowCount: attempt ? 1 : 0 };
    }
    if (sql.includes("UPDATE delivery_attempts SET status='ASSIGNED',error_message=NULL")) {
      const attempt = state.attempts.find((row) => row.id === String(values[0])); if (attempt) attempt.status = 'ASSIGNED'; return { rows: [], rowCount: attempt ? 1 : 0 };
    }
    if (sql.includes('SELECT delivery_provider,external_delivery_id FROM orders')) return { rows: [{ delivery_provider: state.order.delivery_provider, external_delivery_id: state.order.external_delivery_id }], rowCount: 1 };
    if (sql.includes('INSERT INTO deliveries')) { state.deliveries.push({ order_id: values[0], provider: values[1], external_delivery_id: values[2] }); return { rows: [], rowCount: 1 }; }
    if (sql.includes('UPDATE orders SET delivery_status=$1,status=$2')) { state.order.status = values[1]; state.order.delivery_status = values[0]; return { rows: [], rowCount: 1 }; }
    if (sql.includes('UPDATE deliveries SET status=$1')) return { rows: [], rowCount: 1 };
    throw new Error(`Unexpected SQL: ${sql}`);
  }
  const pool = { query, async connect() { return { query, release() {} }; } };
  return { pool, state };
}

function provider(names, handlers) {
  return { providers: names, async requestQuote() {}, async createDispatch(name, input) { return handlers[name](input); }, async cancelDispatch(name, id) { this.cancelled.push([name, id]); }, cancelled: [], async reconcileStatus() { return { status: 'ASSIGNED' }; } };
}

test('provider interface exposes ordered, credential-free secondary stubs', async () => {
  const adapter = createDeliveryProvider({ providerOrder: ['RAPIDO', 'PROVIDER_2', 'PROVIDER_3'] });
  assert.deepEqual(adapter.providers, ['RAPIDO', 'PROVIDER_2', 'PROVIDER_3']);
  assert.equal(typeof adapter.requestQuote, 'function');
  assert.equal(typeof adapter.createDispatch, 'function');
  assert.equal(typeof adapter.cancelDispatch, 'function');
  assert.equal(typeof adapter.reconcileStatus, 'function');
  const request = await adapter.createDispatch('PROVIDER_2', {});
  assert.match(request.externalDeliveryId, /^provider_2-/);
  assert.equal(request.status, 'REQUESTED');
});

test('FREE_LOCAL and <=2 km stay SELF with zero provider calls or attempts', async () => {
  for (const order of [{ delivery_mode: 'FREE_LOCAL', distance_km: '1.900000' }, { delivery_mode: 'RAPIDO', distance_km: '2.000000' }]) {
    const { pool, state } = harness(order);
    let calls = 0;
    const deliveryProvider = provider(['RAPIDO'], { RAPIDO: async () => { calls += 1; return { status: 'ASSIGNED', externalDeliveryId: 'must-not-exist' }; } });
    const result = await dispatchOrder(pool, { orderId: '81', deliveryProvider, providerOrder: ['RAPIDO'] });
    assert.equal(result.selfDelivery, true);
    assert.equal(state.order.delivery_provider, 'SELF');
    assert.equal(state.order.external_delivery_id, null);
    assert.equal(state.order.attention_required, false);
    assert.equal(state.attempts.length, 0);
    assert.equal(calls, 0);
    assert.deepEqual(deliveryProvider.cancelled, []);
  }
});

test('first provider assignment wins without trying the fallback', async () => {
  const { pool, state } = harness();
  const seen = [];
  const deliveryProvider = provider(['RAPIDO', 'PROVIDER_2'], {
    RAPIDO: async () => { seen.push('RAPIDO'); return { status: 'ASSIGNED', externalDeliveryId: 'r-1' }; },
    PROVIDER_2: async () => { seen.push('PROVIDER_2'); return { status: 'ASSIGNED', externalDeliveryId: 'p2-1' }; }
  });
  await dispatchOrder(pool, { orderId: '81', deliveryProvider, providerOrder: deliveryProvider.providers });
  assert.deepEqual(seen, ['RAPIDO']);
  assert.equal(state.order.delivery_provider, 'RAPIDO');
  assert.equal(state.attempts[0].status, 'ASSIGNED');
});

test('NO_DRIVER cancels the first attempt and waterfall assigns the second provider', async () => {
  const { pool, state } = harness();
  const deliveryProvider = provider(['RAPIDO', 'PROVIDER_2'], {
    RAPIDO: async () => ({ status: 'NO_DRIVER', externalDeliveryId: 'r-no-driver' }),
    PROVIDER_2: async () => ({ status: 'ASSIGNED', externalDeliveryId: 'p2-winner' })
  });
  await dispatchOrder(pool, { orderId: '81', deliveryProvider, providerOrder: deliveryProvider.providers });
  assert.deepEqual(deliveryProvider.cancelled, [['RAPIDO', 'r-no-driver']]);
  assert.deepEqual(state.attempts.map((attempt) => attempt.status), ['NO_DRIVER', 'ASSIGNED']);
  assert.equal(state.order.delivery_provider, 'PROVIDER_2');
});

test('concurrent ASSIGNED webhooks atomically keep the first provider and cancel the loser', async () => {
  const { pool, state } = harness();
  state.attempts.push({ id: '1', order_id: '81', provider: 'RAPIDO', external_delivery_id: 'r-race', status: 'REQUESTED' }, { id: '2', order_id: '81', provider: 'PROVIDER_2', external_delivery_id: 'p2-race', status: 'REQUESTED' });
  const deliveryProvider = provider(['RAPIDO', 'PROVIDER_2'], {});
  const results = await Promise.all([
    applyProviderWebhook(pool, { provider: 'RAPIDO', externalDeliveryId: 'r-race', status: 'ASSIGNED', eventId: 'evt-r', deliveryProvider }),
    applyProviderWebhook(pool, { provider: 'PROVIDER_2', externalDeliveryId: 'p2-race', status: 'ASSIGNED', eventId: 'evt-p2', deliveryProvider })
  ]);
  assert.equal(state.order.delivery_provider, 'RAPIDO');
  assert.equal(state.attempts.filter((attempt) => attempt.status === 'ASSIGNED').length, 1);
  assert.equal(state.attempts.filter((attempt) => attempt.status === 'CANCELLED').length, 1);
  assert.equal(deliveryProvider.cancelled.length, 1);
  assert.equal(results.filter((result) => result.cancelled).length, 1);
});

test('asynchronous NO_DRIVER webhook resumes at the next provider in the waterfall', async () => {
  const { pool, state } = harness();
  state.attempts.push({ id: '1', order_id: '81', provider: 'RAPIDO', external_delivery_id: 'r-late-no-driver', status: 'REQUESTED' });
  const deliveryProvider = provider(['RAPIDO', 'PROVIDER_2'], {
    RAPIDO: async () => { throw new Error('terminal provider was retried'); },
    PROVIDER_2: async () => ({ status: 'ASSIGNED', externalDeliveryId: 'p2-after-webhook' })
  });
  const result = await applyProviderWebhook(pool, { provider: 'RAPIDO', externalDeliveryId: 'r-late-no-driver', status: 'NO_DRIVER', eventId: 'evt-no-driver', deliveryProvider });
  assert.equal(result.fallback.assigned, true);
  assert.equal(state.order.delivery_provider, 'PROVIDER_2');
  assert.deepEqual(state.attempts.map((attempt) => attempt.status), ['NO_DRIVER', 'ASSIGNED']);
});

test('all providers failing surfaces attention_required for manual dispatch', async () => {
  const { pool, state } = harness();
  const deliveryProvider = provider(['RAPIDO', 'PROVIDER_2'], {
    RAPIDO: async () => { throw new Error('offline'); },
    PROVIDER_2: async () => ({ status: 'NO_DRIVER' })
  });
  const result = await dispatchOrder(pool, { orderId: '81', deliveryProvider, providerOrder: deliveryProvider.providers });
  assert.equal(result.attentionRequired, true);
  assert.equal(state.order.attention_required, true);
  assert.deepEqual(state.attempts.map((attempt) => attempt.status), ['FAILED', 'NO_DRIVER']);
});

test('timed out dispatch falls back and cancels a provider response that arrives late', async () => {
  const { pool, state } = harness();
  const deliveryProvider = provider(['RAPIDO', 'PROVIDER_2'], {
    RAPIDO: () => new Promise((resolve) => setTimeout(() => resolve({ status: 'ASSIGNED', externalDeliveryId: 'late-rider' }), 40)),
    PROVIDER_2: async () => ({ status: 'ASSIGNED', externalDeliveryId: 'p2-winner' })
  });
  await dispatchOrder(pool, { orderId: '81', deliveryProvider, providerOrder: deliveryProvider.providers, timeoutMs: 10 });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(state.order.delivery_provider, 'PROVIDER_2');
  assert.deepEqual(deliveryProvider.cancelled, [['RAPIDO', 'late-rider']]);
});

test('order cancellation while a dispatch is in flight cancels the returned rider', async () => {
  const { pool, state } = harness();
  const deliveryProvider = provider(['RAPIDO'], {
    RAPIDO: async () => { state.order.status = 'CANCELLED'; return { status: 'ASSIGNED', externalDeliveryId: 'cancelled-order-rider' }; }
  });
  const result = await dispatchOrder(pool, { orderId: '81', deliveryProvider, providerOrder: deliveryProvider.providers });
  assert.equal(result.cancelled, true);
  assert.equal(state.order.delivery_provider, null);
  assert.equal(state.attempts[0].status, 'CANCELLED');
  assert.deepEqual(deliveryProvider.cancelled, [['RAPIDO', 'cancelled-order-rider']]);
});
