'use strict';

const express = require('express');
const multer = require('multer');
const { z } = require('zod');
const { authenticateToken, requireAdmin, requireMasterAdmin } = require('../middleware/auth');
const { calculateDiscount, loadApplicableOffer, createOrder, haversineKm, deliveryQuote } = require('../services/orders');
const { inspectImage } = require('../services/menuImageStorage');
const { verifyHmac } = require('../services/webhookSignature');

const idSchema = z.string().regex(/^[1-9][0-9]{0,17}$/);

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function createApiRouter({ pool, io, config, metrics, menuImageStorage }) {
  const router = express.Router();
  const authenticate = authenticateToken(config);
  const imageUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 8, parts: 9 },
    fileFilter(req, file, callback) {
      if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) {
        const error = new Error('Only JPEG, PNG, and WebP image uploads are allowed.');
        error.status = 400;
        error.code = 'INVALID_IMAGE_TYPE';
        return callback(error);
      }
      return callback(null, true);
    }
  }).single('image');

  const createMenuSchema = z.object({
    name: z.string().trim().min(1).max(100), description: z.string().trim().max(500).default(''),
    category: z.enum(['Combos', 'Burgers & Wraps', 'Snacks', 'Drinks']),
    priceCents: z.preprocess((value) => typeof value === 'string' && value !== '' ? Number(value) : value, z.number().int().min(0).max(10000000)),
    isVegetarian: z.preprocess((value) => typeof value === 'string' ? value === 'true' : value, z.boolean()),
    imageUrl: z.string().trim().url().refine((value) => {
      try {
        const url = new URL(value);
        return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
      } catch { return false; }
    }, 'Image URL must use HTTP or HTTPS and contain no credentials.').optional()
  }).strict();

  router.get('/branches', asyncRoute(async (_req, res) => {
    const result = await pool.query('SELECT id, name, address, lat, lng FROM branches WHERE is_active ORDER BY name');
    res.json({ branches: result.rows });
  }));

  router.get('/delivery/quote', asyncRoute(async (req, res) => {
    const schema = z.object({ branchId: z.coerce.number().int().positive(), customerLat: z.coerce.number().finite().min(-90).max(90), customerLng: z.coerce.number().finite().min(-180).max(180) }).strict();
    const parsed = schema.safeParse(req.query);
    if (!parsed.success) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Delivery coordinates are invalid.' } });
    const branch = await pool.query('SELECT lat,lng FROM branches WHERE id=$1 AND is_active', [parsed.data.branchId]);
    if (!branch.rowCount) return res.status(404).json({ error: { code: 'BRANCH_UNAVAILABLE', message: 'Selected branch is unavailable.' } });
    const distanceKm = haversineKm(Number(branch.rows[0].lat), Number(branch.rows[0].lng), parsed.data.customerLat, parsed.data.customerLng);
    return res.json({ distanceKm: Number(distanceKm.toFixed(3)), ...deliveryQuote(distanceKm, config.DELIVERY_RATE_CENTS_PER_KM) });
  }));

  router.get('/home', asyncRoute(async (req, res) => {
    const branchId = req.query.branchId === undefined ? null : Number(req.query.branchId);
    const dietaryType = req.query.dietaryType;
    if ((branchId !== null && (!Number.isSafeInteger(branchId) || branchId < 1)) || (dietaryType && !['VEG', 'NON_VEG'].includes(dietaryType))) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid branchId or dietaryType.' } });
    const [menu, offers] = await Promise.all([
      pool.query(`SELECT m.id, m.name, m.description, m.category, COALESCE(bm.price_override_cents,m.price_cents) AS price_cents, m.is_vegetarian, m.dietary_type, m.image_url,
                         COALESCE((SELECT jsonb_agg(jsonb_build_object('id', a.id, 'name', a.name, 'price_cents', a.price_cents) ORDER BY a.id)
                                     FROM menu_add_ons a WHERE a.menu_item_id = m.id AND a.is_available = TRUE), '[]'::jsonb) AS add_ons
                    FROM menu_items m LEFT JOIN branch_menu_items bm ON bm.menu_item_id=m.id AND bm.branch_id=$1
                   WHERE m.is_available = TRUE AND ($2::text IS NULL OR m.dietary_type=$2)
                     AND ($1::bigint IS NULL OR (bm.is_available=TRUE AND EXISTS (SELECT 1 FROM branches b WHERE b.id=$1 AND b.is_active)))
                   ORDER BY m.category, m.id`, [branchId, dietaryType || null]),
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
    const order = await createOrder(pool, req.body, { deliveryRateCentsPerKm: config.DELIVERY_RATE_CENTS_PER_KM, paymentGateway: config.paymentGateway });
    metrics.orders.inc();
    const itemIds = Array.isArray(req.body?.items) ? req.body.items.map((item) => item?.menuItemId).filter(Number.isInteger) : [];
    const types = itemIds.length ? await pool.query('SELECT DISTINCT dietary_type FROM menu_items WHERE id=ANY($1::bigint[])', [itemIds]) : { rows: [] };
    for (const row of types.rows) metrics.ordersByBranch.inc({ branch_id: String(order.branch_id), dietary_type: row.dietary_type, delivery_mode: order.delivery_mode });
    const payload = { id: order.id, status: order.status, created_at: order.created_at };
    io.emit('order:created', payload);
    res.status(201).json({ order: payload, subtotal_cents: order.subtotal_cents, discount_cents: order.discount_cents, total_cents: order.total_cents,
      distance_km: order.distance_km, delivery_fee_cents: order.delivery_fee_cents, delivery_mode: order.delivery_mode,
      payment: { ...order.payment, mode: config.PAYMENT_MODE, keyId: config.PAYMENT_MODE === 'razorpay' ? config.RAZORPAY_KEY_ID : undefined } });
  }));

  router.post('/payments/webhook', asyncRoute(async (req, res) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body || {}));
    const provided = req.get('x-razorpay-signature') || req.get('x-payment-signature') || '';
    const valid = verifyHmac(raw, provided, config.PAYMENT_WEBHOOK_SECRET);
    if (!valid) { metrics.paymentWebhooks.inc({ outcome: 'INVALID_SIGNATURE' }); return res.status(401).json({ error: { code: 'INVALID_SIGNATURE', message: 'Webhook signature is invalid.' } }); }
    let event;
    try { event = JSON.parse(raw.toString('utf8')); } catch { return res.status(400).json({ error: { code: 'INVALID_WEBHOOK', message: 'Webhook payload is invalid.' } }); }
    const normalized = event.payload?.payment?.entity ? {
      orderId: event.payload.payment.entity.order_id, paymentId: event.payload.payment.entity.id,
      status: event.event === 'payment.captured' ? 'PAID' : event.event === 'payment.failed' ? 'FAILED' : null
    } : event;
    const schema = z.object({ orderId: z.union([z.coerce.number().int().positive(), z.string().min(1).max(200)]), paymentId: z.string().min(1).max(200), status: z.enum(['PAID', 'FAILED']) }).strict().safeParse(normalized);
    if (!schema.success) return res.status(400).json({ error: { code: 'INVALID_WEBHOOK', message: 'Webhook payload is invalid.' } });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const payment = await client.query(`UPDATE payments SET status=$1,gateway_payment_id=$2,updated_at=now() WHERE order_id::text=$3 OR gateway_order_id=$3 RETURNING order_id,status`, [schema.data.status, schema.data.paymentId, String(schema.data.orderId)]);
      if (!payment.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Payment not found.' } }); }
      await client.query('UPDATE orders SET status=$1,updated_at=now() WHERE id=$2', [schema.data.status === 'PAID' ? 'CONFIRMED' : 'CANCELLED', payment.rows[0].order_id]);
      await client.query('COMMIT');
      metrics.paymentWebhooks.inc({ outcome: schema.data.status });
      io.emit('order:status', { id: payment.rows[0].order_id, status: schema.data.status === 'PAID' ? 'CONFIRMED' : 'CANCELLED' });
      return res.json({ received: true, status: schema.data.status });
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  }));

  router.get('/orders/:id/tracking', asyncRoute(async (req, res) => {
    if (!idSchema.safeParse(req.params.id).success) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Order ID is invalid.' } });
    const result = await pool.query(`SELECT o.id,o.status,o.distance_km,o.delivery_fee_cents,o.delivery_mode,o.customer_address,
      b.name AS branch_name,b.address AS pickup_address,b.lat AS pickup_lat,b.lng AS pickup_lng,d.rider_name,d.tracking_url,d.status AS delivery_status
      FROM orders o JOIN branches b ON b.id=o.branch_id LEFT JOIN deliveries d ON d.order_id=o.id WHERE o.id=$1`, [req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Order not found.' } });
    const row = result.rows[0];
    return res.json({ orderId: row.id, status: row.status, distanceKm: Number(row.distance_km), deliveryFeeCents: row.delivery_fee_cents,
      deliveryMode: row.delivery_mode, pickup: { branch: row.branch_name, address: row.pickup_address, lat: row.pickup_lat, lng: row.pickup_lng },
      drop: { address: row.customer_address }, riderName: row.rider_name, trackingUrl: row.tracking_url, deliveryStatus: row.delivery_status });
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
              o.subtotal_cents, o.discount_cents, o.total_cents, o.created_at, o.branch_id, o.distance_km, o.delivery_fee_cents, o.delivery_mode,
              COALESCE(jsonb_agg(jsonb_build_object(
                'id', oi.id, 'menuItemId', oi.menu_item_id, 'name', oi.item_name,
                'quantity', oi.quantity, 'unitPriceCents', oi.unit_price_cents, 'addOns', oi.add_ons
              )) FILTER (WHERE oi.id IS NOT NULL), '[]'::jsonb) AS items
         FROM orders o LEFT JOIN order_items oi ON oi.order_id = o.id
        WHERE ($1::bigint IS NULL OR o.branch_id=$1)
        GROUP BY o.id ORDER BY o.created_at DESC LIMIT 200`, [req.auth.role === 'BRANCH_ADMIN' ? req.auth.branchId : null]
    );
    res.json({ orders: result.rows });
  }));

  async function insights(whereSql, params = []) {
    const [summary, top, modes, statuses] = await Promise.all([
      pool.query(`SELECT COALESCE(sum(total_cents) FILTER (WHERE status NOT IN ('PENDING_PAYMENT','CANCELLED')),0)::bigint AS revenue_cents,
        count(*)::integer AS order_count, COALESCE(avg(total_cents),0)::numeric(12,2) AS average_order_value_cents FROM orders ${whereSql}`, params),
      pool.query(`SELECT oi.menu_item_id, oi.item_name AS name, sum(oi.quantity)::integer AS quantity FROM order_items oi JOIN orders o ON o.id=oi.order_id ${whereSql ? whereSql.replace('WHERE ', 'WHERE ') + ' AND ' : 'WHERE '}
        o.status NOT IN ('PENDING_PAYMENT','CANCELLED') GROUP BY oi.menu_item_id, oi.item_name ORDER BY quantity DESC LIMIT 5`, params),
      pool.query(`SELECT delivery_mode, count(*)::integer AS order_count FROM orders ${whereSql}${whereSql ? ' AND' : ' WHERE'} delivery_mode IS NOT NULL GROUP BY delivery_mode`, params),
      pool.query(`SELECT status, count(*)::integer AS order_count FROM orders ${whereSql}${whereSql ? ' AND' : ' WHERE'} true GROUP BY status ORDER BY status`, params)
    ]);
    return { ...summary.rows[0], topItems: top.rows, deliveryModes: modes.rows, statusBreakdown: statuses.rows };
  }
  router.get('/admin/insights/master', authenticate, requireMasterAdmin, asyncRoute(async (_req, res) => {
    const [all, branches] = await Promise.all([insights(''), pool.query(`SELECT b.id,b.name,COALESCE(sum(o.total_cents) FILTER (WHERE o.status NOT IN ('PENDING_PAYMENT','CANCELLED')),0)::bigint AS revenue_cents,count(o.id)::integer AS order_count,COALESCE(avg(o.total_cents),0)::numeric(12,2) AS average_order_value_cents FROM branches b LEFT JOIN orders o ON o.branch_id=b.id WHERE b.is_active GROUP BY b.id ORDER BY b.name`)]);
    res.json({ ...all, byBranch: branches.rows });
  }));
  router.get('/admin/branches/:id/insights', authenticate, requireAdmin, asyncRoute(async (req, res) => {
    if (!idSchema.safeParse(req.params.id).success) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Branch ID is invalid.' } });
    if (req.auth.role === 'BRANCH_ADMIN' && String(req.auth.branchId) !== req.params.id) return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Branch administrators can only view their own branch.' } });
    res.json(await insights('WHERE branch_id=$1', [req.params.id]));
  }));

  router.get('/admin/menu', authenticate, requireAdmin, asyncRoute(async (req, res) => {
    const result = await pool.query(`SELECT id, name, description, category, price_cents,
      is_vegetarian, is_available, image_url FROM menu_items ORDER BY id`);
    res.json({ menuItems: result.rows });
  }));

  router.post('/admin/menu', authenticate, requireAdmin, imageUpload, asyncRoute(async (req, res) => {
    const parsed = createMenuSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Request body is invalid.', details: parsed.error.flatten() } });
    if (req.file && parsed.data.imageUrl) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Provide either an image upload or imageUrl, not both.' } });
    const { name, description, category, priceCents, isVegetarian } = parsed.data;
    let storedImage;
    if (req.file) {
      inspectImage(req.file.buffer, req.file.mimetype);
      storedImage = await menuImageStorage.store({ buffer: req.file.buffer, contentType: req.file.mimetype });
    }
    try {
      const result = await pool.query(`INSERT INTO menu_items (name, description, category, price_cents, is_vegetarian, dietary_type, image_url)
        VALUES ($1, $2, $3, $4, $5, CASE WHEN $5 THEN 'VEG' ELSE 'NON_VEG' END, $6) RETURNING id, name, description, category, price_cents, is_vegetarian, dietary_type, is_available, image_url`,
      [name, description, category, priceCents, isVegetarian, storedImage?.url || parsed.data.imageUrl || null]);
      return res.status(201).json({ menuItem: result.rows[0] });
    } catch (error) {
      if (storedImage) await menuImageStorage.remove(storedImage.key).catch(() => {});
      throw error;
    }
  }));

  router.post('/admin/menu/:id/image', authenticate, requireAdmin, imageUpload, asyncRoute(async (req, res) => {
    if (!idSchema.safeParse(req.params.id).success) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Menu item ID is invalid.' } });
    if (!req.file) return res.status(400).json({ error: { code: 'INVALID_IMAGE', message: 'Choose an image file to upload.' } });
    inspectImage(req.file.buffer, req.file.mimetype);
    const storedImage = await menuImageStorage.store({ buffer: req.file.buffer, contentType: req.file.mimetype });
    try {
      const result = await pool.query(`UPDATE menu_items SET image_url = $1 WHERE id = $2
        RETURNING id, name, description, category, price_cents, is_vegetarian, is_available, image_url`,
      [storedImage.url, req.params.id]);
      if (!result.rowCount) {
        await menuImageStorage.remove(storedImage.key);
        return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Menu item not found.' } });
      }
      return res.json({ menuItem: result.rows[0] });
    } catch (error) {
      await menuImageStorage.remove(storedImage.key).catch(() => {});
      throw error;
    }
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
    const parsed = z.object({ status: z.enum(['CONFIRMED', 'PREPARING', 'READY_FOR_PICKUP', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED']) }).strict().safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Request body is invalid.', details: parsed.error.flatten() } });
    const current = await pool.query(`SELECT o.*,b.lat AS branch_lat,b.lng AS branch_lng,b.address AS branch_address FROM orders o LEFT JOIN branches b ON b.id=o.branch_id WHERE o.id=$1`, [req.params.id]);
    if (!current.rowCount) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Order not found.' } });
    if (req.auth.role === 'BRANCH_ADMIN' && String(req.auth.branchId) !== String(current.rows[0].branch_id)) return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Branch administrators can only update their own orders.' } });
    const transitions = { CONFIRMED: ['PENDING_PAYMENT'], PREPARING: ['CONFIRMED'], READY_FOR_PICKUP: ['PREPARING'], OUT_FOR_DELIVERY: ['READY_FOR_PICKUP'], DELIVERED: ['OUT_FOR_DELIVERY'], CANCELLED: ['PENDING_PAYMENT', 'CONFIRMED', 'PREPARING', 'READY_FOR_PICKUP', 'OUT_FOR_DELIVERY'] };
    if (!transitions[parsed.data.status].includes(current.rows[0].status)) return res.status(409).json({ error: { code: 'INVALID_TRANSITION', message: `Cannot move an order from ${current.rows[0].status} to ${parsed.data.status}.` } });
    if (parsed.data.status === 'CONFIRMED' && current.rows[0].status !== 'PENDING_PAYMENT') return res.status(409).json({ error: { code: 'INVALID_TRANSITION', message: 'Only pending orders can be confirmed.' } });
    if (parsed.data.status === 'CONFIRMED') {
      const paid = await pool.query("SELECT 1 FROM payments WHERE order_id=$1 AND status='PAID'", [req.params.id]);
      if (!paid.rowCount) return res.status(409).json({ error: { code: 'PAYMENT_REQUIRED', message: 'A paid payment is required before confirmation.' } });
    }
    let delivery;
    if (parsed.data.status === 'READY_FOR_PICKUP' && current.rows[0].delivery_mode === 'RAPIDO') {
      const existing = await pool.query('SELECT 1 FROM deliveries WHERE order_id=$1 AND status IN (\'CREATED\',\'ASSIGNED\',\'PICKED_UP\')', [req.params.id]);
      if (!existing.rowCount) {
        try { delivery = await config.deliveryProvider.createBooking({
        pickup: { lat: Number(current.rows[0].branch_lat), lng: Number(current.rows[0].branch_lng), address: current.rows[0].branch_address },
        drop: { lat: Number(current.rows[0].customer_lat), lng: Number(current.rows[0].customer_lng), address: current.rows[0].customer_address }
        }); } catch (error) { metrics.deliveryBookings.inc({ status: 'FAILED' }); throw error; }
      }
      if (delivery) await pool.query(`INSERT INTO deliveries (order_id,provider,external_booking_id,rider_name,rider_phone,tracking_url,status)
        VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (order_id) DO UPDATE SET external_booking_id=EXCLUDED.external_booking_id,rider_name=EXCLUDED.rider_name,rider_phone=EXCLUDED.rider_phone,tracking_url=EXCLUDED.tracking_url,status=EXCLUDED.status,updated_at=now()`,
      [req.params.id, config.DELIVERY_PROVIDER, delivery.externalBookingId, delivery.riderName, delivery.riderPhone, delivery.trackingUrl, delivery.status]);
      if (delivery) metrics.deliveryBookings.inc({ status: 'CREATED' });
    }
    if (parsed.data.status === 'CANCELLED') {
      const booking = await pool.query('SELECT external_booking_id FROM deliveries WHERE order_id=$1 AND external_booking_id IS NOT NULL', [req.params.id]);
      if (booking.rowCount) await config.deliveryProvider.cancelBooking(booking.rows[0].external_booking_id);
    }
    const updated = await pool.query(
      `UPDATE orders SET status = $1, updated_at = now() WHERE id = $2
       RETURNING id, status, updated_at`, [parsed.data.status, req.params.id]
    );
    if (!updated.rowCount) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Order not found.' } });
    const deliveryStatus = { OUT_FOR_DELIVERY: 'PICKED_UP', DELIVERED: 'DELIVERED', CANCELLED: 'CANCELLED' }[parsed.data.status];
    if (deliveryStatus) await pool.query('UPDATE deliveries SET status=$1,updated_at=now() WHERE order_id=$2', [deliveryStatus, req.params.id]);
    io.emit('order:status', updated.rows[0]);
    return res.json({ order: updated.rows[0] });
  }));

  return router;
}

module.exports = { createApiRouter };
