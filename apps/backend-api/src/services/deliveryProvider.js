'use strict';

const { randomUUID } = require('node:crypto');

function normalizeProviderList(value) {
  const list = (Array.isArray(value) ? value : String(value || 'RAPIDO').split(','))
    .map((provider) => String(provider).trim().toUpperCase()).filter(Boolean);
  const unique = [...new Set(list)];
  if (!unique.length || unique.some((provider) => !/^[A-Z][A-Z0-9_]{1,39}$/.test(provider))) throw new Error('DELIVERY_PROVIDER_ORDER must be a comma-separated list of provider names.');
  return unique;
}

function createDeliveryProvider({ mode = 'mock', apiKey = '', baseUrl = '', apiToken = '', providerOrder = ['RAPIDO'], adapters = {} } = {}) {
  if (mode === 'rapido' && (!apiKey || !baseUrl)) throw new Error('RAPIDO_API_KEY and RAPIDO_API_BASE_URL are required for the Rapido adapter.');
  const order = normalizeProviderList(providerOrder);
  async function request(path, options = {}) {
    const response = await fetch(`${baseUrl.replace(/\/$/, '')}${path}`, { ...options, headers: { Authorization: `Bearer ${apiToken || apiKey}`, 'Content-Type': 'application/json', ...options.headers } });
    if (!response.ok) throw new Error(`Delivery provider request failed (${response.status}).`);
    return response.status === 204 ? {} : response.json();
  }
  const rapido = {
    async requestQuote() { return { provider: 'RAPIDO', amountCents: null }; },
    async createDispatch({ pickup, drop, idempotencyKey, signal }) {
      if (mode === 'rapido') {
        const data = await request('/bookings', { method: 'POST', signal, headers: idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}, body: JSON.stringify({ pickup, drop }) });
        return { externalDeliveryId: data.id, status: data.status || 'REQUESTED', riderName: data.rider?.name || null, riderPhone: data.rider?.phone || null, trackingUrl: data.trackingUrl || null };
      }
      const id = `mock-${randomUUID()}`;
      return { externalDeliveryId: id, status: 'ASSIGNED', riderName: 'Mock Rider', riderPhone: '+910000000000', trackingUrl: `https://tracking.example.invalid/${id}` };
    },
    async cancelDispatch(externalDeliveryId) { if (mode === 'rapido') return request(`/bookings/${encodeURIComponent(externalDeliveryId)}/cancel`, { method: 'POST', body: '{}' }); return { externalDeliveryId, status: 'CANCELLED' }; },
    async reconcileStatus(externalDeliveryId) { if (mode === 'rapido') { const data = await request(`/bookings/${encodeURIComponent(externalDeliveryId)}`); return { ...data, externalDeliveryId }; } return { externalDeliveryId, status: 'ASSIGNED' }; }
  };
  const allAdapters = { RAPIDO: rapido, ...adapters };
  for (const provider of order) allAdapters[provider] ||= {
    async requestQuote() { return { provider, amountCents: 0 }; },
    async createDispatch() { const id = `${provider.toLowerCase()}-${randomUUID()}`; return { externalDeliveryId: id, status: 'REQUESTED' }; },
    async cancelDispatch(externalDeliveryId) { return { externalDeliveryId, status: 'CANCELLED' }; },
    async reconcileStatus(externalDeliveryId) { return { externalDeliveryId, status: 'REQUESTED' }; }
  };
  function adapterFor(provider) {
    const name = String(provider).toUpperCase();
    if (!order.includes(name)) throw new Error(`Delivery provider ${name} is not in the configured fallback order.`);
    return { name, adapter: allAdapters[name] };
  }
  const api = {
    providers: order,
    requestQuote(provider, input) { const { adapter } = adapterFor(provider); return adapter.requestQuote(input); },
    createDispatch(provider, input) { const { adapter } = adapterFor(provider); return adapter.createDispatch(input); },
    cancelDispatch(provider, externalDeliveryId) { const { adapter } = adapterFor(provider); return adapter.cancelDispatch(externalDeliveryId); },
    reconcileStatus(provider, externalDeliveryId) { const { adapter } = adapterFor(provider); return adapter.reconcileStatus(externalDeliveryId); },
    // Compatibility for callers using the previous single-provider API.
    async createBooking(input) { const result = await api.createDispatch(order[0], input); return { ...result, status: mode === 'mock' ? 'CREATED' : result.status, externalBookingId: result.externalDeliveryId }; },
    cancelBooking(externalDeliveryId) { return api.cancelDispatch(order[0], externalDeliveryId); },
    getTrackingStatus(externalDeliveryId) { return api.reconcileStatus(order[0], externalDeliveryId); },
    async handleWebhook(payload) { return payload; }
  };
  return api;
}

module.exports = { createDeliveryProvider, normalizeProviderList };
