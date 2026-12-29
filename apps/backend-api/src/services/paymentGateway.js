'use strict';

const { randomUUID } = require('node:crypto');

function createPaymentGateway(config) {
  return {
    async createOrder({ amountCents, receipt }) {
      if (config.PAYMENT_MODE === 'mock') return { id: `mock_${randomUUID()}`, amount: amountCents, currency: 'INR', mode: 'mock' };
      if (!config.RAZORPAY_KEY_ID || !config.RAZORPAY_KEY_SECRET) throw new Error('Razorpay credentials are not configured.');
      const response = await fetch('https://api.razorpay.com/v1/orders', {
        method: 'POST', headers: { Authorization: `Basic ${Buffer.from(`${config.RAZORPAY_KEY_ID}:${config.RAZORPAY_KEY_SECRET}`).toString('base64')}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ amount: amountCents, currency: 'INR', receipt })
      });
      if (!response.ok) throw new Error('Payment provider could not create an order.');
      return response.json();
    },
    async getOrderPayments(orderId) {
      if (config.PAYMENT_MODE !== 'razorpay' || !config.RAZORPAY_KEY_ID || !config.RAZORPAY_KEY_SECRET) throw new Error('Razorpay verification is unavailable.');
      const response = await fetch(`https://api.razorpay.com/v1/orders/${encodeURIComponent(orderId)}/payments`, {
        headers: { Authorization: `Basic ${Buffer.from(`${config.RAZORPAY_KEY_ID}:${config.RAZORPAY_KEY_SECRET}`).toString('base64')}` }
      });
      if (!response.ok) throw new Error('Payment provider could not verify this payment.');
      return response.json();
    }
  };
}

module.exports = { createPaymentGateway };
