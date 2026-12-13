'use strict';

const { z } = require('zod');

const orderSchema = z.object({
  customerName: z.string().trim().min(1).max(100),
  customerPhone: z.string().trim().regex(/^\+?[0-9]{8,15}$/),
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

async function createOrder(pool, payload) {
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
    const ids = input.items.map((item) => item.menuItemId);
    const menuResult = await client.query(
      `SELECT id, name, price_cents FROM menu_items
        WHERE id = ANY($1::bigint[]) AND is_available = TRUE FOR SHARE`, [ids]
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
    const orderResult = await client.query(
      `INSERT INTO orders (customer_name, customer_phone, promo_code, subtotal_cents, discount_cents, total_cents)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, status, subtotal_cents, discount_cents, total_cents, created_at`,
      [input.customerName, input.customerPhone, offer?.code ?? null, subtotal, discount, subtotal - discount]
    );
    const order = orderResult.rows[0];
    for (const line of lines) {
      await client.query(
        `INSERT INTO order_items (order_id, menu_item_id, item_name, quantity, unit_price_cents, add_ons)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
        [order.id, line.menu.id, line.menu.name, line.quantity, line.unitPrice,
          JSON.stringify(line.addons.map((addon) => ({ id: addon.id, name: addon.name, priceCents: Number(addon.price_cents) })))]
      );
    }
    await client.query('COMMIT');
    return order;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

module.exports = { orderSchema, calculateDiscount, loadApplicableOffer, createOrder };
