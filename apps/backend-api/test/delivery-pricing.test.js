'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { deliveryQuote, haversineKm, orderSchema } = require('../src/services/orders');

test('distance pricing excludes the first 2 km and uses ceiling paise rounding', () => {
  assert.deepEqual(deliveryQuote(1.999, 2500), { deliveryMode: 'FREE_LOCAL', deliveryFeeCents: 0, baseDeliveryFeeCents: 0, extraRideFareCents: 0, billableKm: 0 });
  assert.deepEqual(deliveryQuote(2, 2500), { deliveryMode: 'FREE_LOCAL', deliveryFeeCents: 0, baseDeliveryFeeCents: 0, extraRideFareCents: 0, billableKm: 0 });
  const beyond = deliveryQuote(2.001, 2500);
  assert.equal(beyond.deliveryMode, 'RAPIDO');
  assert.equal(beyond.extraRideFareCents, 3);
  assert.ok(Math.abs(beyond.billableKm - 0.001) < 1e-12);
  assert.equal(deliveryQuote(3, 2500, 100).extraRideFareCents, 2600);
});

test('server distance uses branch and selected pin coordinates', () => {
  const oneDegreeAtEquator = haversineKm(0, 0, 0, 1);
  assert.ok(oneDegreeAtEquator > 111 && oneDegreeAtEquator < 112);
  assert.equal(haversineKm(12.9, 77.5, 12.9, 77.5), 0);
});

test('recipient fields are order scoped and defaults do not overwrite customer fields', () => {
  const parsed = orderSchema.parse({ customerName: 'Account holder', customerPhone: '+919999999999', recipientName: 'Friend', recipientPhone: '+918888888888', locationSource: 'MAP_PICK', branchId: 1, customerLat: 12, customerLng: 77, customerAddress: '12 Main Street', paymentMethod: 'UPI', items: [{ menuItemId: 1, quantity: 1 }] });
  assert.equal(parsed.customerPhone, '+919999999999');
  assert.equal(parsed.recipientPhone, '+918888888888');
  assert.equal(parsed.locationSource, 'MAP_PICK');
});
