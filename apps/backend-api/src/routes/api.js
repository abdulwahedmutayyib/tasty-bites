'use strict';

const express = require('express');
const { z } = require('zod');
const { authenticateToken, requireAdmin } = require('../middleware/auth');
const { calculateDiscount, loadApplicableOffer, createOrder } = require('../services/orders');

const statusSchema = z.object({
  status: z.enum(['PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED'])
}).strict();
const idSchema = z.string().regex(/^[1-9][0-9]{0,17}$/);

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function createApiRouter({ pool, io, config, metrics }) {
  const router = express.Router();
  const authenticate = authenticateToken(config);

  router.get('/home', asyncRoute(async (req, res) => {
    const [menu, offers] = await Promise.all([
      pool.query(`SELECT m.id, m.name, m.description, m.category, m.price_cents, m.is_vegetarian,
                         COALESCE((SELECT jsonb_agg(jsonb_build_object('id', a.id, 'name', a.name, 'price_cents', a.price_cents) ORDER BY a.id)
                                     FROM menu_add_ons a WHERE a.menu_item_id = m.id AND a.is_available = TRUE), '[]'::jsonb) AS add_ons
                    FROM menu_items m WHERE m.is_available = TRUE ORDER BY m.category, m.id`),
      pool.query(`SELECT code, description, discount_type, discount_value,
                         minimum_subtotal_cents, maximum_discount_cents, ends_at
                    FROM offers WHERE is_active = TRUE AND starts_at <= now()
                      AND (ends_at IS NULL OR ends_at > now()) ORDER BY id`)
    ]);
    res.json({ menuItems: menu.rows, offers: offers.rows });
  }));

  router.post('/offers/apply', asyncRoute(async (req, res) => {
    const schema = z.object({ code: z.string().trim().toUpperCase().min(1).max(32), subtotal: z.number().int().min(0).max(100000000) }).strict();
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Request body is invalid.', details: parsed.error.flatten() } });
    const offerResult = await pool.query(
      `SELECT code, description, discount_type, discount_value, minimum_subtotal_cents,
              maximum_discount_cents FROM offers
        WHERE code = $1 AND is_active = TRUE AND starts_at <= now()
          AND (ends_at IS NULL OR ends_at > now())`, [parsed.data.code]
    );
    const offer = offerResult.rows[0];
    if (!offer || parsed.data.subtotal < offer.minimum_subtotal_cents) {
      return res.status(422).json({ error: { code: 'PROMO_NOT_APPLICABLE', message: 'Promo code is invalid or the order does not meet its minimum.' } });
    }
    return res.json({ code: offer.code, description: offer.description, discount_cents: calculateDiscount(offer, parsed.data.subtotal) });
  }));

  const orderLimiter = require('express-rate-limit').rateLimit({
    windowMs: config.RATE_LIMIT_WINDOW_MS,
    limit: config.ORDER_RATE_LIMIT_MAX,
    standardHeaders: 'draft-7', legacyHeaders: false,
    message: { error: { code: 'RATE_LIMITED', message: 'Too many orders. Please retry later.' } }
  });
  router.post('/orders', orderLimiter, asyncRoute(async (req, res) => {
    const order = await createOrder(pool, req.body);
    metrics.orders.inc();
    const payload = { id: order.id, status: order.status, created_at: order.created_at };
    io.emit('order:created', payload);
    res.status(201).json({ order: payload, subtotal_cents: order.subtotal_cents, discount_cents: order.discount_cents, total_cents: order.total_cents });
  }));

  router.get('/orders/:id', asyncRoute(async (req, res) => {
    if (!idSchema.safeParse(req.params.id).success) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Order ID is invalid.' } });
    const result = await pool.query('SELECT id, status, created_at, updated_at FROM orders WHERE id = $1', [req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Order not found.' } });
    return res.json({ order: result.rows[0] });
  }));

  router.get('/admin/orders', authenticate, requireAdmin, asyncRoute(async (req, res) => {
    const result = await pool.query(
      `SELECT o.id, o.customer_name, o.customer_phone, o.status, o.promo_code,
              o.subtotal_cents, o.discount_cents, o.total_cents, o.created_at,
              COALESCE(jsonb_agg(jsonb_build_object(
                'id', oi.id, 'menuItemId', oi.menu_item_id, 'name', oi.item_name,
                'quantity', oi.quantity, 'unitPriceCents', oi.unit_price_cents, 'addOns', oi.add_ons
              )) FILTER (WHERE oi.id IS NOT NULL), '[]'::jsonb) AS items
         FROM orders o LEFT JOIN order_items oi ON oi.order_id = o.id
        GROUP BY o.id ORDER BY o.created_at DESC LIMIT 200`
    );
    res.json({ orders: result.rows });
  }));

  router.get('/admin/menu', authenticate, requireAdmin, asyncRoute(async (req, res) => {
    const result = await pool.query(`SELECT id, name, description, category, price_cents,
      is_vegetarian, is_available FROM menu_items ORDER BY id`);
    res.json({ menuItems: result.rows });
  }));

  router.post('/admin/menu', authenticate, requireAdmin, asyncRoute(async (req, res) => {
    const schema = z.object({
      name: z.string().trim().min(1).max(100), description: z.string().trim().max(500).default(''),
      category: z.enum(['Combos', 'Burgers & Wraps', 'Snacks', 'Drinks']),
      priceCents: z.number().int().min(0).max(10000000), isVegetarian: z.boolean()
    }).strict();
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Request body is invalid.', details: parsed.error.flatten() } });
    const { name, description, category, priceCents, isVegetarian } = parsed.data;
    const result = await pool.query(`INSERT INTO menu_items (name, description, category, price_cents, is_vegetarian)
      VALUES ($1, $2, $3, $4, $5) RETURNING id, name, description, category, price_cents, is_vegetarian, is_available`,
    [name, description, category, priceCents, isVegetarian]);
    res.status(201).json({ menuItem: result.rows[0] });
  }));

  router.patch('/admin/menu/:id/availability', authenticate, requireAdmin, asyncRoute(async (req, res) => {
    if (!idSchema.safeParse(req.params.id).success) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Menu item ID is invalid.' } });
    const parsed = z.object({ isAvailable: z.boolean() }).strict().safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Request body is invalid.', details: parsed.error.flatten() } });
    const result = await pool.query(`UPDATE menu_items SET is_available = $1 WHERE id = $2
      RETURNING id, name, is_available`, [parsed.data.isAvailable, req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Menu item not found.' } });
    return res.json({ menuItem: result.rows[0] });
  }));

  router.patch('/admin/orders/:id/status', authenticate, requireAdmin, asyncRoute(async (req, res) => {
    if (!idSchema.safeParse(req.params.id).success) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Order ID is invalid.' } });
    const parsed = statusSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Request body is invalid.', details: parsed.error.flatten() } });
    const updated = await pool.query(
      `UPDATE orders SET status = $1, updated_at = now() WHERE id = $2
       RETURNING id, status, updated_at`, [parsed.data.status, req.params.id]
    );
    if (!updated.rowCount) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Order not found.' } });
    io.emit('order:status', updated.rows[0]);
    return res.json({ order: updated.rows[0] });
  }));

  return router;
}

module.exports = { createApiRouter };
