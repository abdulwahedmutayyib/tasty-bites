'use strict';

const { z } = require('zod');

function haversineKm(lat1, lng1, lat2, lng2) {
  const radians = (degrees) => degrees * Math.PI / 180;
  const dLat = radians(lat2 - lat1);
  const dLng = radians(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(radians(lat1)) * Math.cos(radians(lat2)) * Math.sin(dLng / 2) ** 2;
  return 6371.0088 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function deliveryQuote(distanceKm, rateCentsPerKm, baseSurchargeCents = 0) {
  const extraRideFareCents = distanceKm <= 2 ? 0 : Math.ceil((distanceKm - 2) * rateCentsPerKm) + baseSurchargeCents;
  return { deliveryMode: distanceKm <= 2 ? 'FREE_LOCAL' : 'RAPIDO', deliveryFeeCents: 0,
    baseDeliveryFeeCents: 0, extraRideFareCents, billableKm: Math.max(0, distanceKm - 2) };
}

const orderSchema = z.object({
  customerName: z.string().trim().min(1).max(100),
  customerPhone: z.string().trim().regex(/^\+?[0-9]{8,15}$/),
  branchId: z.number().int().positive(),
  customerLat: z.number().finite().min(-90).max(90),
  customerLng: z.number().finite().min(-180).max(180),
  customerAddress: z.string().trim().min(5).max(500),
  recipientName: z.string().trim().min(1).max(100).optional(),
  recipientPhone: z.string().trim().regex(/^\+?[0-9]{8,15}$/).optional(),
  locationSource: z.enum(['CURRENT_LOCATION', 'MAP_PICK', 'MANUAL']).default('MANUAL'),
  supersedesOrderId: z.number().int().positive().optional(),
  paymentMethod: z.enum(['UPI', 'CARD']),
  items: z.array(z.object({
    menuItemId: z.number().int().positive(),
    quantity: z.number().int().min(1).max(20),
    addOnIds: z.array(z.number().int().positive()).max(10).default([])
  }).strict()).min(1).max(30),
  promoCode: z.string().trim().toUpperCase().min(1).max(32).optional()
}).strict();

function calculateDiscount(offer, subtotal) {
  if (subtotal < offer.minimum_subtotal_cents) return 0;
  let discount = offer.discount_type === 'FIXED'
    ? offer.discount_value
    : Math.floor((subtotal * offer.discount_value) / 100);
  if (offer.maximum_discount_cents !== null) discount = Math.min(discount, offer.maximum_discount_cents);
  return Math.max(0, Math.min(discount, subtotal));
}

async function loadApplicableOffer(db, code, subtotal) {
  if (!code) return { offer: null, discount: 0 };
  const result = await db.query(
    `SELECT code, discount_type, discount_value, minimum_subtotal_cents,
            maximum_discount_cents
       FROM offers
      WHERE code = $1 AND is_active = TRUE AND starts_at <= now()
        AND (ends_at IS NULL OR ends_at > now())`, [code]
  );
  const offer = result.rows[0];
  if (!offer || subtotal < offer.minimum_subtotal_cents) {
    const error = new Error('Promo code is invalid or the order does not meet its minimum.');
    error.status = 422;
    error.code = 'PROMO_NOT_APPLICABLE';
    throw error;
  }
  return { offer, discount: calculateDiscount(offer, subtotal) };
}

async function createOrder(pool, payload, options = {}) {
  const parsed = orderSchema.safeParse(payload);
  if (!parsed.success) {
    const error = new Error('Request body is invalid.');
    error.status = 400;
    error.code = 'VALIDATION_ERROR';
    error.details = parsed.error.flatten();
    throw error;
  }
  const input = parsed.data;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (input.supersedesOrderId) {
      const stale = await client.query('SELECT status,customer_phone FROM orders WHERE id=$1 FOR UPDATE', [input.supersedesOrderId]);
      if (!stale.rowCount || stale.rows[0].customer_phone !== input.customerPhone || stale.rows[0].status !== 'PENDING_PAYMENT') {
        const error = new Error('The pending order can no longer be replaced. Please refresh your order status.'); error.status = 409; error.code = 'ORDER_REPLACEMENT_CONFLICT'; throw error;
      }
      await client.query("UPDATE payments SET status='FAILED',updated_at=now() WHERE order_id=$1 AND status='PENDING'", [input.supersedesOrderId]);
      await client.query("UPDATE orders SET status='CANCELLED',updated_at=now() WHERE id=$1 AND status='PENDING_PAYMENT'", [input.supersedesOrderId]);
    }
    const branchResult = await client.query('SELECT id, lat, lng, address FROM branches WHERE id = $1 AND is_active = TRUE', [input.branchId]);
    if (!branchResult.rowCount) { const error = new Error('Selected branch is unavailable.'); error.status = 422; error.code = 'BRANCH_UNAVAILABLE'; throw error; }
    const branch = branchResult.rows[0];
    const distanceKm = Number(haversineKm(Number(branch.lat), Number(branch.lng), input.customerLat, input.customerLng).toFixed(6));
    const quote = deliveryQuote(distanceKm, options.extraKmRateCents ?? options.deliveryRateCentsPerKm ?? 0, options.rapidoBaseSurchargeCents ?? 0);
    const ids = input.items.map((item) => item.menuItemId);
    const menuResult = await client.query(
      `SELECT m.id, m.name, COALESCE(bm.price_override_cents, m.price_cents) AS price_cents
         FROM menu_items m LEFT JOIN branch_menu_items bm ON bm.menu_item_id = m.id AND bm.branch_id = $2
        WHERE m.id = ANY($1::bigint[]) AND (m.is_global OR bm.branch_id IS NOT NULL)
          AND COALESCE(bm.is_available,m.is_available)=TRUE FOR SHARE OF m`, [ids, input.branchId]
    );
    const menus = new Map(menuResult.rows.map((row) => [String(row.id), row]));
    if (menus.size !== new Set(ids.map(String)).size) {
      const error = new Error('One or more menu items are unavailable.');
      error.status = 422;
      error.code = 'ITEM_UNAVAILABLE';
      throw error;
    }

    const addonIds = [...new Set(input.items.flatMap((item) => item.addOnIds))];
    const addonResult = addonIds.length ? await client.query(
      `SELECT id, menu_item_id, name, price_cents FROM menu_add_ons
        WHERE id = ANY($1::bigint[]) AND is_available = TRUE FOR SHARE`, [addonIds]
    ) : { rows: [] };
    const addons = new Map(addonResult.rows.map((row) => [String(row.id), row]));
    if (addons.size !== addonIds.length) {
      const error = new Error('One or more add-ons are unavailable.');
      error.status = 422;
      error.code = 'ADDON_UNAVAILABLE';
      throw error;
    }

    let subtotal = 0;
    const lines = input.items.map((item) => {
      const menu = menus.get(String(item.menuItemId));
      const selectedAddons = item.addOnIds.map((id) => {
        const addon = addons.get(String(id));
        if (String(addon.menu_item_id) !== String(menu.id)) {
          const error = new Error('An add-on does not belong to its menu item.');
          error.status = 422;
          error.code = 'INVALID_ADDON';
          throw error;
        }
        return addon;
      });
      if (new Set(item.addOnIds).size !== item.addOnIds.length) {
        const error = new Error('Duplicate add-ons are not allowed.');
        error.status = 400;
        error.code = 'VALIDATION_ERROR';
        throw error;
      }
      const unitPrice = Number(menu.price_cents) + selectedAddons.reduce((sum, addon) => sum + Number(addon.price_cents), 0);
      subtotal += unitPrice * item.quantity;
      return { menu, quantity: item.quantity, unitPrice, addons: selectedAddons };
    });
    if (!Number.isSafeInteger(subtotal)) {
      const error = new Error('Order total is out of range.');
      error.status = 422;
      error.code = 'TOTAL_OUT_OF_RANGE';
      throw error;
    }

    const { offer, discount } = await loadApplicableOffer(client, input.promoCode, subtotal);
    const total = subtotal - discount + quote.baseDeliveryFeeCents + quote.extraRideFareCents;
    const orderResult = await client.query(
      `INSERT INTO orders (customer_name, customer_phone, recipient_name, recipient_phone, location_source, promo_code, subtotal_cents, discount_cents, total_cents,
         status, branch_id, customer_lat, customer_lng, customer_address, distance_km, delivery_fee_cents, base_delivery_fee_cents, extra_ride_fare_cents, delivery_mode,
         delivery_provider, delivery_status, attention_required)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'PENDING_PAYMENT',$10,$11,$12,$13,$14,$15,$16,$17,$18,
         CASE WHEN $18='FREE_LOCAL' THEN 'SELF' ELSE NULL END,
         CASE WHEN $18='FREE_LOCAL' THEN 'SELF' ELSE NULL END,FALSE)
       RETURNING id, status, subtotal_cents, discount_cents, total_cents, created_at, branch_id, distance_km, delivery_fee_cents, base_delivery_fee_cents, extra_ride_fare_cents, delivery_mode, delivery_provider, delivery_status, attention_required`,
      [input.customerName, input.customerPhone, input.recipientName || input.customerName, input.recipientPhone || input.customerPhone, input.locationSource,
        offer?.code ?? null, subtotal, discount, total, input.branchId, input.customerLat, input.customerLng, input.customerAddress, distanceKm.toFixed(6), quote.deliveryFeeCents,
        quote.baseDeliveryFeeCents, quote.extraRideFareCents, quote.deliveryMode]
    );
    const order = orderResult.rows[0];
    const gatewayOrder = options.paymentGateway ? await options.paymentGateway.createOrder({ amountCents: total, receipt: `order-${order.id}` }) : { id: `mock_${order.id}` };
    const payment = await client.query(`INSERT INTO payments (order_id, gateway_order_id, method, amount_cents, status)
      VALUES ($1,$2,$3,$4,'PENDING') RETURNING id, gateway_order_id, method, amount_cents, status`, [order.id, gatewayOrder.id, input.paymentMethod, total]);
    for (const line of lines) {
      await client.query(
        `INSERT INTO order_items (order_id, menu_item_id, item_name, quantity, unit_price_cents, add_ons)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
        [order.id, line.menu.id, line.menu.name, line.quantity, line.unitPrice,
          JSON.stringify(line.addons.map((addon) => ({ id: addon.id, name: addon.name, priceCents: Number(addon.price_cents) })))]
      );
    }
    await client.query('COMMIT');
    return { ...order, payment: payment.rows[0] };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

module.exports = { orderSchema, calculateDiscount, loadApplicableOffer, createOrder, haversineKm, deliveryQuote };
