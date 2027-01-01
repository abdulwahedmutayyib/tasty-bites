'use strict';

const { randomUUID } = require('node:crypto');

function createDeliveryProvider({ mode = 'mock', apiKey = '', baseUrl = '', apiToken = '' } = {}) {
  if (mode === 'rapido' && (!apiKey || !baseUrl)) throw new Error('RAPIDO_API_KEY and RAPIDO_API_BASE_URL are required for the Rapido adapter.');
  async function request(path, options = {}) {
    const response = await fetch(`${baseUrl.replace(/\/$/, '')}${path}`, { ...options, headers: { Authorization: `Bearer ${apiToken || apiKey}`, 'Content-Type': 'application/json', ...options.headers } });
    if (!response.ok) throw new Error(`Delivery aggregator request failed (${response.status}).`);
    return response.status === 204 ? {} : response.json();
  }
  return {
    async createBooking({ pickup, drop, idempotencyKey }) {
      if (mode === 'rapido') { const data = await request('/bookings', { method: 'POST', headers: idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}, body: JSON.stringify({ pickup, drop }) }); return { externalBookingId: data.id, status: data.status || 'CREATED', riderName: data.rider?.name || null, riderPhone: data.rider?.phone || null, trackingUrl: data.trackingUrl || null }; }
      const id = `mock-${randomUUID()}`;
      return { externalBookingId: id, status: 'CREATED', riderName: 'Mock Rider', riderPhone: '+910000000000', trackingUrl: `https://tracking.example.invalid/${id}`, pickup, drop };
    },
    async cancelBooking(externalBookingId) { if (mode === 'rapido') return request(`/bookings/${encodeURIComponent(externalBookingId)}/cancel`, { method: 'POST', body: '{}' }); return { externalBookingId, status: 'CANCELLED' }; },
    async getTrackingStatus(externalBookingId) { if (mode === 'rapido') return request(`/bookings/${encodeURIComponent(externalBookingId)}`); return { externalBookingId, status: 'CREATED' }; },
    async handleWebhook(payload) { return payload; }
  };
}

module.exports = { createDeliveryProvider };
