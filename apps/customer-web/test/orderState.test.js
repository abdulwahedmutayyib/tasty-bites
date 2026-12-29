import assert from 'node:assert/strict';
import test from 'node:test';
import { fulfillmentProgress, fulfillmentStatuses, keepOrderInCart, promoteConfirmedOrder } from '../src/orderState.js';

test('pending payment remains in cart and never enters Orders', () => {
  assert.equal(keepOrderInCart('PENDING_PAYMENT'), true);
  assert.deepEqual(promoteConfirmedOrder([], { id: '10', status: 'PENDING_PAYMENT' }), []);
});

test('only verified confirmation promotes an order, once', () => {
  const confirmed = { id: '10', status: 'CONFIRMED' };
  assert.equal(keepOrderInCart('CONFIRMED'), false);
  assert.deepEqual(promoteConfirmedOrder([], confirmed), [confirmed]);
  assert.deepEqual(promoteConfirmedOrder([confirmed], confirmed), [confirmed]);
});

test('customer fulfillment display follows every backend status in order', () => {
  assert.deepEqual(fulfillmentStatuses, ['CONFIRMED', 'PREPARING', 'READY_FOR_PICKUP', 'OUT_FOR_DELIVERY', 'DELIVERED']);
  assert.deepEqual(fulfillmentStatuses.map(fulfillmentProgress), [0, 1, 2, 3, 4]);
  assert.equal(fulfillmentProgress('PENDING_PAYMENT'), -1);
});
