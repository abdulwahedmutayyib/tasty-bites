'use strict';

const express = require('express');
const multer = require('multer');
const { z } = require('zod');
const { authenticateToken, requireAdmin, requireMasterAdmin } = require('../middleware/auth');
const { calculateDiscount, loadApplicableOffer, createOrder, haversineKm, deliveryQuote } = require('../services/orders');
const { inspectImage } = require('../services/menuImageStorage');
const { verifyHmac } = require('../services/webhookSignature');
const crypto = require('node:crypto');

function verifyPassword(password, stored) {
  if (!stored || typeof stored !== 'string') return false;
  const [scheme, salt, expected] = stored.split('$');
  if (scheme !== 'scrypt' || !salt || !expected) return false;
  const actual = crypto.scryptSync(password, salt, 64).toString('hex');
  return actual.length === expected.length && crypto.timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
}

const idSchema = z.string().regex(/^[1-9][0-9]{0,17}$/);

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function createApiRouter({ pool, io, config, metrics, menuImageStorage }) {
  const router = express.Router();
  const authenticate = authenticateToken(config);
  router.post('/admin/auth/login', asyncRoute(async (req, res) => {
    const parsed = z.object({ email: z.string().email().max(254), password: z.string().min(1).max(200) }).strict().safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Email or password is invalid.' } });
    const result = await pool.query('SELECT id,email,display_name,role,branch_id,password_hash FROM users WHERE lower(email)=lower($1) AND role IN (\'ADMIN\',\'BRANCH_ADMIN\')', [parsed.data.email]);
    const user = result.rows[0];
    if (!user || !verifyPassword(parsed.data.password, user.password_hash)) return res.status(401).json({ error: { code: 'INVALID_CREDENTIALS', message: 'Email or password is incorrect.' } });
    const jwt = require('jsonwebtoken');
    const token = jwt.sign({ role: user.role, branchId: user.branch_id === null ? null : String(user.branch_id) }, config.JWT_SECRET, { subject: String(user.id), issuer: config.JWT_ISSUER, audience: config.JWT_AUDIENCE, algorithm: 'HS256', expiresIn: '12h' });
    return res.json({ token, user: { email: user.email, displayName: user.display_name, role: user.role, branchId: user.branch_id } });
  }));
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
    }, 'Image URL must use HTTP or HTTPS and contain no credentials.').optional(),
    branchId: z.preprocess((value) => value === undefined || value === '' ? undefined : Number(value), z.number().int().positive().optional()),
    isAvailable: z.preprocess((value) => value === undefined ? true : (typeof value === 'string' ? value === 'true' : value), z.boolean()).optional()
  }).strict();

  router.get('/branches', asyncRoute(async (_req, res) => {
    const result = await pool.query('SELECT id, name, address, lat, lng, is_active FROM branches ORDER BY name');
    res.json({ branches: result.rows });
  }));

  router.get('/admin/branches', authenticate, requireAdmin, asyncRoute(async (req, res) => {
    const result = req.auth.role === 'BRANCH_ADMIN'
      ? await pool.query('SELECT id,name,is_active FROM branches WHERE id=$1 ORDER BY name', [req.auth.branchId])
      : await pool.query('SELECT id,name,is_active FROM branches ORDER BY name');
    res.json({ branches: result.rows });
  }));

  router.patch('/admin/branches/:id/status', authenticate, requireAdmin, asyncRoute(async (req, res) => {
    if (!idSchema.safeParse(req.params.id).success) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Branch ID is invalid.' } });
    const parsed = z.object({ isActive: z.boolean() }).strict().safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Request body is invalid.' } });
    if (req.auth.role === 'BRANCH_ADMIN' && String(req.auth.branchId) !== req.params.id) return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Branch administrators can only change their own store status.' } });
    const result = await pool.query('UPDATE branches SET is_active=$1 WHERE id=$2 RETURNING id,name,is_active', [parsed.data.isActive, req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Branch not found.' } });
    io.emit('branch:status', result.rows[0]);
    return res.json({ branch: result.rows[0] });
  }));

  router.get('/delivery/quote', asyncRoute(async (req, res) => {
    const schema = z.object({ branchId: z.coerce.number().int().positive(), customerLat: z.coerce.number().finite().min(-90).max(90), customerLng: z.coerce.number().finite().min(-180).max(180) }).strict();
    const parsed = schema.safeParse(req.query);
    if (!parsed.success) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Delivery coordinates are invalid.' } });
    const branch = await pool.query('SELECT lat,lng FROM branches WHERE id=$1 AND is_active', [parsed.data.branchId]);
    if (!branch.rowCount) return res.status(404).json({ error: { code: 'BRANCH_UNAVAILABLE', message: 'Selected branch is unavailable.' } });
    const distanceKm = haversineKm(Number(branch.rows[0].lat), Number(branch.rows[0].lng), parsed.data.customerLat, parsed.data.customerLng);
    return res.json({ distanceKm: Number(distanceKm.toFixed(6)), ...deliveryQuote(distanceKm, config.EXTRA_KM_RATE_CENTS ?? config.DELIVERY_RATE_CENTS_PER_KM, config.RAPIDO_BASE_SURCHARGE_CENTS || 0) });
  }));

  router.get('/home', asyncRoute(async (req, res) => {
    const branchId = req.query.branchId === undefined ? null : Number(req.query.branchId);
    const dietaryType = req.query.dietaryType;
    if ((branchId !== null && (!Number.isSafeInteger(branchId) || branchId < 1)) || (dietaryType && !['VEG', 'NON_VEG'].includes(dietaryType))) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid branchId or dietaryType.' } });
    const [menu, offers] = await Promise.all([
      pool.query(`SELECT m.id, m.name, m.description, m.category,
                         COALESCE(bm.price_override_cents,m.price_cents) AS price_cents,
                         COALESCE(bm.is_available,m.is_available) AS is_available,
                         m.is_vegetarian, m.dietary_type, m.image_url,
                         COALESCE((SELECT jsonb_agg(jsonb_build_object('id', a.id, 'name', a.name, 'price_cents', a.price_cents) ORDER BY a.id)
                                     FROM menu_add_ons a WHERE a.menu_item_id = m.id AND a.is_available = TRUE), '[]'::jsonb) AS add_ons
                    FROM menu_items m LEFT JOIN branch_menu_items bm ON bm.menu_item_id=m.id AND bm.branch_id=$1
                   WHERE COALESCE(bm.is_available,m.is_available) = TRUE AND ($2::text IS NULL OR m.dietary_type=$2)
                     AND ($1::bigint IS NULL OR ((m.is_global OR bm.branch_id IS NOT NULL) AND COALESCE(bm.is_available,m.is_available)=TRUE AND EXISTS (SELECT 1 FROM branches b WHERE b.id=$1 AND b.is_active)))
                   ORDER BY m.category, m.id`, [branchId, dietaryType || null]),
      pool.query(`SELECT code, description, label, discount_type, discount_value, menu_item_id, category,
                         minimum_subtotal_cents, maximum_discount_cents, ends_at
                    FROM offers WHERE is_active = TRUE AND starts_at <= now()
                      AND (ends_at IS NULL OR ends_at > now()) AND (branch_id IS NULL OR branch_id=$1) ORDER BY id`, [branchId])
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

  router.get('/admin/offers', authenticate, requireAdmin, asyncRoute(async (req, res) => {
    const result = await pool.query('SELECT id,code,description,label,discount_type,discount_value,minimum_subtotal_cents,maximum_discount_cents,starts_at,ends_at,is_active,menu_item_id,category,branch_id FROM offers WHERE ($1::bigint IS NULL OR branch_id IS NULL OR branch_id=$1) ORDER BY id DESC', [req.auth.role === 'BRANCH_ADMIN' ? req.auth.branchId : null]);
    res.json({ offers: result.rows });
  }));
  router.post('/admin/offers', authenticate, requireAdmin, asyncRoute(async (req, res) => {
    const parsed = z.object({ code:z.string().trim().toUpperCase().min(1).max(32), description:z.string().trim().min(1).max(300), label:z.string().trim().min(1).max(60), discountType:z.enum(['FIXED','PERCENT']), discountValue:z.number().int().positive(), menuItemId:z.coerce.number().int().positive().nullable().optional(), category:z.enum(['Combos','Burgers & Wraps','Snacks','Drinks']).nullable().optional(), branchId:z.coerce.number().int().positive().nullable().optional(), isActive:z.boolean().default(true) }).strict().safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error:{code:'VALIDATION_ERROR',message:'Request body is invalid.'} });
    const branchId = req.auth.role === 'BRANCH_ADMIN' ? Number(req.auth.branchId) : parsed.data.branchId;
    if (req.auth.role === 'BRANCH_ADMIN' && parsed.data.branchId && branchId !== parsed.data.branchId) return res.status(403).json({error:{code:'FORBIDDEN',message:'Branch administrators can only manage their own branch.'}});
    const d=parsed.data;
    const result = await pool.query('INSERT INTO offers(code,description,label,discount_type,discount_value,menu_item_id,category,branch_id,is_active) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *', [d.code,d.description,d.label,d.discountType,d.discountValue,d.menuItemId||null,d.category||null,branchId||null,d.isActive]);
    res.status(201).json({offer:result.rows[0]});
  }));
  router.patch('/admin/offers/:id', authenticate, requireAdmin, asyncRoute(async (req, res) => {
    const parsed = z.object({label:z.string().trim().min(1).max(60).optional(),description:z.string().trim().min(1).max(300).optional(),discountValue:z.number().int().positive().optional(),isActive:z.boolean().optional()}).strict().safeParse(req.body);
    if (!idSchema.safeParse(req.params.id).success || !parsed.success || !Object.keys(parsed.data||{}).length) return res.status(400).json({error:{code:'VALIDATION_ERROR',message:'Request is invalid.'}});
    const existing=await pool.query('SELECT branch_id FROM offers WHERE id=$1',[req.params.id]);
    if (!existing.rowCount) return res.status(404).json({error:{code:'NOT_FOUND',message:'Offer not found.'}});
    if (req.auth.role==='BRANCH_ADMIN' && String(existing.rows[0].branch_id)!==String(req.auth.branchId)) return res.status(403).json({error:{code:'FORBIDDEN',message:'Branch administrators can only manage their own offers.'}});
    const d=parsed.data; const result=await pool.query('UPDATE offers SET label=COALESCE($1,label),description=COALESCE($2,description),discount_value=COALESCE($3,discount_value),is_active=COALESCE($4,is_active) WHERE id=$5 RETURNING *',[d.label??null,d.description??null,d.discountValue??null,d.isActive??null,req.params.id]);
    res.json({offer:result.rows[0]});
  }));
  router.delete('/admin/offers/:id', authenticate, requireAdmin, asyncRoute(async (req, res) => {
    if (req.auth.role==='BRANCH_ADMIN') { const check=await pool.query('SELECT branch_id FROM offers WHERE id=$1',[req.params.id]); if (!check.rowCount) return res.status(404).json({error:{code:'NOT_FOUND',message:'Offer not found.'}}); if (String(check.rows[0].branch_id)!==String(req.auth.branchId)) return res.status(403).json({error:{code:'FORBIDDEN',message:'Branch administrators can only manage their own offers.'}}); }
    const result=await pool.query('DELETE FROM offers WHERE id=$1 RETURNING id',[req.params.id]); if(!result.rowCount) return res.status(404).json({error:{code:'NOT_FOUND',message:'Offer not found.'}}); res.json({deleted:true});
  }));

  const orderLimiter = require('express-rate-limit').rateLimit({
    windowMs: config.RATE_LIMIT_WINDOW_MS,
    limit: config.ORDER_RATE_LIMIT_MAX,
    standardHeaders: 'draft-7', legacyHeaders: false,
    message: { error: { code: 'RATE_LIMITED', message: 'Too many orders. Please retry later.' } }
  });
  router.post('/orders', orderLimiter, asyncRoute(async (req, res) => {
    const order = await createOrder(pool, req.body, { extraKmRateCents: config.EXTRA_KM_RATE_CENTS ?? config.DELIVERY_RATE_CENTS_PER_KM, rapidoBaseSurchargeCents: config.RAPIDO_BASE_SURCHARGE_CENTS || 0, paymentGateway: config.paymentGateway });
    metrics.orders.inc();
    const itemIds = Array.isArray(req.body?.items) ? req.body.items.map((item) => item?.menuItemId).filter(Number.isInteger) : [];
    const types = itemIds.length ? await pool.query('SELECT DISTINCT dietary_type FROM menu_items WHERE id=ANY($1::bigint[])', [itemIds]) : { rows: [] };
    for (const row of types.rows) metrics.ordersByBranch.inc({ branch_id: String(order.branch_id), dietary_type: row.dietary_type, delivery_mode: order.delivery_mode });
    const payload = { id: order.id, status: order.status, created_at: order.created_at };
    io.emit('order:created', payload);
    res.status(201).json({ order: payload, subtotal_cents: order.subtotal_cents, discount_cents: order.discount_cents, total_cents: order.total_cents,
      distance_km: order.distance_km, delivery_fee_cents: order.delivery_fee_cents, base_delivery_fee_cents: order.base_delivery_fee_cents,
      extra_ride_fare_cents: order.extra_ride_fare_cents, delivery_mode: order.delivery_mode,
      payment: { ...order.payment, mode: config.PAYMENT_MODE, keyId: config.PAYMENT_MODE === 'razorpay' ? config.RAZORPAY_KEY_ID : undefined } });
  }));

  async function applyRapidoStatus(externalBookingId, status, eventId) {
    const normalized = String(status || '').toUpperCase().replace(/[ -]+/g, '_');
    const mapping = {
      ACCEPTED: { delivery: 'ASSIGNED', order: null }, BOOKED: { delivery: 'ASSIGNED', order: null },
      ARRIVED_AT_PICKUP: { delivery: 'ASSIGNED', order: null }, ARRIVED: { delivery: 'ASSIGNED', order: null },
      RIDER_ASSIGNED: { delivery: 'ASSIGNED', order: null },
      PICKED_UP: { delivery: 'PICKED_UP', order: 'OUT_FOR_DELIVERY' }, RIDER_PICKED_UP: { delivery: 'PICKED_UP', order: 'OUT_FOR_DELIVERY' },
      IN_TRANSIT: { delivery: 'PICKED_UP', order: 'OUT_FOR_DELIVERY' }, STARTED: { delivery: 'PICKED_UP', order: 'OUT_FOR_DELIVERY' }, OUT_FOR_DELIVERY: { delivery: 'PICKED_UP', order: 'OUT_FOR_DELIVERY' },
      COMPLETED: { delivery: 'DELIVERED', order: 'DELIVERED' }, DELIVERED: { delivery: 'DELIVERED', order: 'DELIVERED' },
      CANCELLED: { delivery: 'CANCELLED', attention: true }, CANCELED: { delivery: 'CANCELLED', attention: true }, FAILED: { delivery: 'FAILED', attention: true }
    };
    const next = mapping[normalized]; if (!next) return { ignored: true };
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const found = await client.query('SELECT d.id,d.order_id,d.status,o.status AS order_status FROM deliveries d JOIN orders o ON o.id=d.order_id WHERE d.external_booking_id=$1 FOR UPDATE OF d,o', [externalBookingId]);
      if (!found.rowCount) { await client.query('ROLLBACK'); return { missing: true }; }
      const row = found.rows[0];
      const inserted = await client.query('INSERT INTO delivery_webhook_events(event_id,external_booking_id,status) VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING event_id', [eventId || `rapido:${externalBookingId}:${normalized}`, externalBookingId, normalized]);
      if (!inserted.rowCount) { await client.query('COMMIT'); return { duplicate: true, status: row.order_status }; }
      if (row.order_status !== 'DELIVERED' && !next.attention) {
        const rank = { PENDING: 0, CREATED: 0, ASSIGNED: 1, OUT_FOR_DELIVERY: 2, DELIVERED: 3 };
        const currentRank = rank[row.order_status] ?? 0; const nextRank = next.order === 'DELIVERED' ? 3 : next.order === 'OUT_FOR_DELIVERY' ? 2 : 1;
        if (nextRank >= currentRank) {
          await client.query('UPDATE deliveries SET status=$1,attention_required=FALSE,updated_at=now() WHERE id=$2', [next.delivery, row.id]);
          if (next.order) await client.query('UPDATE orders SET status=$1,delivered_at=CASE WHEN $1=\'DELIVERED\' THEN COALESCE(delivered_at,now()) ELSE delivered_at END,updated_at=now() WHERE id=$2 AND status <> \'DELIVERED\'', [next.order, row.order_id]);
        }
      } else if (next.attention && row.order_status !== 'DELIVERED') {
        await client.query('UPDATE deliveries SET status=$1,attention_required=TRUE,updated_at=now() WHERE id=$2', [next.delivery, row.id]);
      }
      await client.query('COMMIT');
      return { orderId: row.order_id, status: next.order || row.order_status, attention: Boolean(next.attention) };
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  }

  router.post('/webhooks/rapido', asyncRoute(async (req, res) => {
    if (!Buffer.isBuffer(req.body)) return res.status(400).json({ error: { code: 'RAW_BODY_REQUIRED', message: 'Webhook raw body is unavailable.' } });
    if (!verifyHmac(req.body, req.get('x-rapido-signature') || '', config.RAPIDO_WEBHOOK_SECRET || '')) return res.status(401).json({ error: { code: 'INVALID_SIGNATURE', message: 'Webhook signature is invalid.' } });
    let payload; try { payload = JSON.parse(req.body.toString('utf8')); } catch { return res.status(400).json({ error: { code: 'INVALID_WEBHOOK', message: 'Webhook payload is invalid.' } }); }
    const parsed = z.object({ eventId: z.string().min(1).max(200).optional(), id: z.string().min(1).max(200).optional(), bookingId: z.string().min(1).max(200).optional(), externalBookingId: z.string().min(1).max(200).optional(), status: z.string().min(1).max(100) }).passthrough().safeParse(payload);
    if (!parsed.success || !(parsed.data.bookingId || parsed.data.externalBookingId || parsed.data.id)) return res.status(400).json({ error: { code: 'INVALID_WEBHOOK', message: 'Webhook payload is invalid.' } });
    const result = await applyRapidoStatus(parsed.data.externalBookingId || parsed.data.bookingId || parsed.data.id, parsed.data.status, parsed.data.eventId || req.get('x-rapido-event-id'));
    if (result.missing) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Delivery booking not found.' } });
    if (result.orderId) io.emit('order:status', { id: result.orderId, status: result.status });
    return res.json({ received: true, ...result });
  }));

  router.post('/payments/webhook', asyncRoute(async (req, res) => {
    if (!Buffer.isBuffer(req.body)) return res.status(400).json({ error: { code: 'RAW_BODY_REQUIRED', message: 'Webhook raw body is unavailable.' } });
    const raw = req.body;
    const provided = req.get('x-razorpay-signature') || req.get('x-payment-signature') || '';
    const valid = verifyHmac(raw, provided, config.PAYMENT_WEBHOOK_SECRET);
    if (!valid) { metrics.paymentWebhooks.inc({ outcome: 'INVALID_SIGNATURE' }); return res.status(401).json({ error: { code: 'INVALID_SIGNATURE', message: 'Webhook signature is invalid.' } }); }
    let event;
    try { event = JSON.parse(raw.toString('utf8')); } catch { return res.status(400).json({ error: { code: 'INVALID_WEBHOOK', message: 'Webhook payload is invalid.' } }); }
    const normalized = event.payload?.payment?.entity ? {
      orderId: event.payload.payment.entity.order_id, paymentId: event.payload.payment.entity.id,
      amount: event.payload.payment.entity.amount,
      status: event.event === 'payment.captured' || event.payload.payment.entity.status === 'captured' ? 'PAID' : event.event === 'payment.failed' ? 'FAILED' : null,
      eventId: req.get('x-razorpay-event-id') || event.id || null
    } : event;
    const schema = z.object({ orderId: z.union([z.coerce.number().int().positive(), z.string().min(1).max(200)]), paymentId: z.string().min(1).max(200), amount: z.coerce.number().int().nonnegative().optional(), status: z.enum(['PAID', 'FAILED']), eventId: z.string().min(1).max(200).nullable().optional() }).strict().safeParse(normalized);
    if (!schema.success) return res.status(400).json({ error: { code: 'INVALID_WEBHOOK', message: 'Webhook payload is invalid.' } });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const payment = await client.query(`SELECT p.order_id,p.status,o.status AS order_status FROM payments p JOIN orders o ON o.id=p.order_id WHERE p.gateway_order_id=$1 OR (p.gateway_order_id IS NULL AND p.order_id::text=$1) FOR UPDATE OF p,o`, [String(schema.data.orderId)]);
      if (!payment.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Payment not found.' } }); }
      const orderId = payment.rows[0].order_id;
      const exactAmount = await client.query('SELECT o.total_cents,p.amount_cents FROM orders o JOIN payments p ON p.order_id=o.id WHERE o.id=$1', [orderId]);
      if (Number(exactAmount.rows[0].total_cents) !== Number(exactAmount.rows[0].amount_cents) || (schema.data.amount !== undefined && Number(schema.data.amount) !== Number(exactAmount.rows[0].amount_cents))) {
        await client.query('ROLLBACK'); return res.status(409).json({ error: { code: 'PAYMENT_AMOUNT_MISMATCH', message: 'Payment amount does not match the server order total.' } });
      }
      const inserted = await client.query(`INSERT INTO payment_webhook_events(event_id,payment_id,order_id,event_type) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING event_id`, [schema.data.eventId || `payment:${schema.data.paymentId}:${schema.data.status}`, schema.data.paymentId, orderId, schema.data.status]);
      if (!inserted.rowCount || payment.rows[0].order_status !== 'PENDING_PAYMENT') {
        await client.query('COMMIT');
        metrics.paymentWebhooks.inc({ outcome: 'DUPLICATE_OR_STALE' });
        return res.json({ received: true, duplicate: true, status: payment.rows[0].order_status });
      }
      if (schema.data.status === 'PAID') {
        await client.query("UPDATE payments SET status='PAID',gateway_payment_id=$1,updated_at=now() WHERE order_id=$2 AND status <> 'PAID'", [schema.data.paymentId, orderId]);
        await client.query("UPDATE orders SET status='CONFIRMED',updated_at=now() WHERE id=$1 AND status='PENDING_PAYMENT'", [orderId]);
      } else {
        await client.query("UPDATE payments SET status='FAILED',gateway_payment_id=$1,updated_at=now() WHERE order_id=$2 AND status='PENDING'", [schema.data.paymentId, orderId]);
      }
      await client.query('COMMIT');
      metrics.paymentWebhooks.inc({ outcome: schema.data.status });
      if (schema.data.status === 'PAID') io.emit('order:status', { id: orderId, status: 'CONFIRMED' });
      return res.json({ received: true, status: schema.data.status === 'PAID' ? 'CONFIRMED' : 'PENDING_PAYMENT' });
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  }));

  router.post('/payments/verify', asyncRoute(async (req, res) => {
    const parsed = z.object({ orderId: z.string().regex(/^[1-9][0-9]{0,17}$/), customerPhone: z.string().regex(/^\+?[0-9]{8,15}$/) }).strict().safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Order ID is invalid.' } });
    const result = await pool.query(`SELECT o.id,o.status,o.customer_phone,o.total_cents,p.gateway_order_id,p.amount_cents,p.status AS payment_status FROM orders o JOIN payments p ON p.order_id=o.id WHERE o.id=$1`, [parsed.data.orderId]);
    if (!result.rowCount) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Order not found.' } });
    const order = result.rows[0];
    if (order.customer_phone !== parsed.data.customerPhone) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Order not found.' } });
    if (order.status === 'CONFIRMED' || order.status === 'PREPARING' || order.status === 'READY_FOR_PICKUP' || order.status === 'OUT_FOR_DELIVERY' || order.status === 'DELIVERED') return res.json({ status: order.status, confirmed: true });
    if (order.status !== 'PENDING_PAYMENT' || !order.gateway_order_id || config.PAYMENT_MODE !== 'razorpay') return res.json({ status: order.status, confirmed: false });
    if (Number(order.amount_cents) !== Number(order.total_cents)) return res.status(409).json({ error: { code: 'PAYMENT_AMOUNT_MISMATCH', message: 'Payment amount no longer matches this order.' } });
    const response = await config.paymentGateway.getOrderPayments(order.gateway_order_id);
    const paid = (response.items || []).find((item) => item.order_id === order.gateway_order_id && item.currency === 'INR' && Number(item.amount) === Number(order.amount_cents) && ['paid', 'captured'].includes(item.status));
    if (!paid) return res.json({ status: 'PENDING_PAYMENT', confirmed: false });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const locked = await client.query("SELECT status FROM orders WHERE id=$1 FOR UPDATE", [order.id]);
      if (locked.rows[0]?.status === 'PENDING_PAYMENT') {
        await client.query("UPDATE payments SET status='PAID',gateway_payment_id=$1,updated_at=now() WHERE order_id=$2", [paid.id, order.id]);
        await client.query("UPDATE orders SET status='CONFIRMED',updated_at=now() WHERE id=$1 AND status='PENDING_PAYMENT'", [order.id]);
      } else if (!['CONFIRMED', 'PREPARING', 'READY_FOR_PICKUP', 'OUT_FOR_DELIVERY', 'DELIVERED'].includes(locked.rows[0]?.status)) {
        await client.query('COMMIT');
        return res.json({ status: locked.rows[0]?.status || 'UNKNOWN', confirmed: false });
      }
      await client.query('COMMIT');
      io.emit('order:status', { id: order.id, status: 'CONFIRMED' });
      return res.json({ status: 'CONFIRMED', confirmed: true });
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  }));

  router.get('/orders/:id/tracking', asyncRoute(async (req, res) => {
    if (!idSchema.safeParse(req.params.id).success) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Order ID is invalid.' } });
    const result = await pool.query(`SELECT o.id,o.status,o.distance_km,o.delivery_fee_cents,o.base_delivery_fee_cents,o.extra_ride_fare_cents,o.delivery_mode,o.customer_address,o.recipient_name,o.recipient_phone,o.location_source,o.subtotal_cents,o.discount_cents,o.total_cents,o.delivered_at,
      b.name AS branch_name,b.address AS pickup_address,b.lat AS pickup_lat,b.lng AS pickup_lng,d.rider_name,d.tracking_url,d.status AS delivery_status,d.attention_required
      FROM orders o JOIN branches b ON b.id=o.branch_id LEFT JOIN deliveries d ON d.order_id=o.id WHERE o.id=$1`, [req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Order not found.' } });
    const row = result.rows[0];
    return res.json({ orderId: row.id, status: row.status, distanceKm: Number(row.distance_km), deliveryFeeCents: row.delivery_fee_cents,
      baseDeliveryFeeCents: row.base_delivery_fee_cents, extraRideFareCents: row.extra_ride_fare_cents, subtotalCents: row.subtotal_cents, discountCents: row.discount_cents, totalCents: row.total_cents,
      recipientName: row.recipient_name, recipientPhone: row.recipient_phone, locationSource: row.location_source, deliveredAt: row.delivered_at, attentionRequired: row.attention_required,
      deliveryMode: row.delivery_mode, pickup: { branch: row.branch_name, address: row.pickup_address, lat: row.pickup_lat, lng: row.pickup_lng },
      drop: { address: row.customer_address }, riderName: row.rider_name, trackingUrl: row.tracking_url, deliveryStatus: row.delivery_status });
  }));

  router.post('/admin/orders/:id/delivery/reconcile', authenticate, requireAdmin, asyncRoute(async (req, res) => {
    if (!idSchema.safeParse(req.params.id).success) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Order ID is invalid.' } });
    const found = await pool.query(`SELECT d.external_booking_id,o.branch_id FROM deliveries d JOIN orders o ON o.id=d.order_id WHERE d.order_id=$1`, [req.params.id]);
    if (!found.rowCount) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Delivery booking not found.' } });
    if (req.auth.role === 'BRANCH_ADMIN' && String(req.auth.branchId) !== String(found.rows[0].branch_id)) return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Branch administrators can only check their own deliveries.' } });
    const remote = await config.deliveryProvider.getTrackingStatus(found.rows[0].external_booking_id);
    const result = await applyRapidoStatus(found.rows[0].external_booking_id, remote.status, remote.eventId || `poll:${found.rows[0].external_booking_id}:${String(remote.status).toUpperCase()}`);
    if (result.orderId) io.emit('order:status', { id: result.orderId, status: result.status });
    return res.json({ received: true, ...result });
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
              o.subtotal_cents, o.discount_cents, o.total_cents, o.created_at, o.branch_id, o.distance_km, o.delivery_fee_cents, o.base_delivery_fee_cents, o.extra_ride_fare_cents, o.delivery_mode,
              o.recipient_name, o.recipient_phone, o.location_source, o.delivered_at,
              COALESCE((SELECT attention_required FROM deliveries d WHERE d.order_id=o.id),FALSE) AS attention_required,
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
    const result = await pool.query(`SELECT m.id, m.name, m.description, m.category, COALESCE(bm.price_override_cents,m.price_cents) AS price_cents,
      m.is_vegetarian, COALESCE(bm.is_available,m.is_available) AS is_available, m.image_url,
      m.is_global,
      bm.branch_id AS branch_id
      FROM menu_items m
      LEFT JOIN branch_menu_items bm ON bm.menu_item_id=m.id AND bm.branch_id=$1
      WHERE $1::bigint IS NULL OR bm.branch_id IS NOT NULL OR m.is_global
      ORDER BY m.id`, [req.auth.role === 'BRANCH_ADMIN' ? req.auth.branchId : null]);
    res.json({ menuItems: result.rows });
  }));

  router.post('/admin/menu', authenticate, requireAdmin, imageUpload, asyncRoute(async (req, res) => {
    const parsed = createMenuSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Request body is invalid.', details: parsed.error.flatten() } });
    if (req.file && parsed.data.imageUrl) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Provide either an image upload or imageUrl, not both.' } });
    const parsedBranch = parsed.data.branchId || (req.auth.role === 'BRANCH_ADMIN' ? Number(req.auth.branchId) : null);
    if (req.auth.role === 'BRANCH_ADMIN' && parsedBranch !== Number(req.auth.branchId)) return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Branch administrators can only manage their own branch.' } });
    const branchCheck = parsedBranch ? await pool.query('SELECT id FROM branches WHERE id=$1 AND is_active', [parsedBranch]) : null;
    if (parsedBranch && !branchCheck.rowCount) return res.status(400).json({ error: { code: 'INVALID_BRANCH', message: 'Branch is unavailable.' } });
    const { name, description, category, priceCents, isVegetarian } = parsed.data;
    let storedImage;
    if (req.file) {
      inspectImage(req.file.buffer, req.file.mimetype);
      storedImage = await menuImageStorage.store({ buffer: req.file.buffer, contentType: req.file.mimetype });
    }
    try {
      const result = await pool.query(`INSERT INTO menu_items (name, description, category, price_cents, is_vegetarian, dietary_type, image_url, is_available, is_global)
        VALUES ($1, $2, $3, $4, $5, CASE WHEN $5 THEN 'VEG' ELSE 'NON_VEG' END, $6, $7, $8) RETURNING id, name, description, category, price_cents, is_vegetarian, dietary_type, is_available, image_url, is_global`,
      [name, description, category, priceCents, isVegetarian, storedImage?.url || parsed.data.imageUrl || null, parsed.data.isAvailable !== false, parsedBranch === null]);
      if (parsedBranch) await pool.query('INSERT INTO branch_menu_items(branch_id,menu_item_id,is_available,price_override_cents) VALUES($1,$2,$3,$4)', [parsedBranch, result.rows[0].id, parsed.data.isAvailable !== false, parsed.data.priceCents]);
      return res.status(201).json({ menuItem: result.rows[0] });
    } catch (error) {
      if (storedImage) await menuImageStorage.remove(storedImage.key).catch(() => {});
      throw error;
    }
  }));

  router.patch('/admin/menu/:id', authenticate, requireAdmin, asyncRoute(async (req, res) => {
    if (!idSchema.safeParse(req.params.id).success) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Menu item ID is invalid.' } });
    const parsed = z.object({ priceCents: z.number().int().min(0).max(10000000).optional(), name: z.string().trim().min(1).max(100).optional(), description: z.string().trim().max(500).optional(), category: z.enum(['Combos','Burgers & Wraps','Snacks','Drinks']).optional(), isVegetarian: z.boolean().optional(), branchId: z.coerce.number().int().positive().optional() }).strict().safeParse(req.body);
    if (!parsed.success || !Object.keys(parsed.data || {}).some(k => k !== 'branchId')) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Request body is invalid.' } });
    const branch = req.auth.role === 'BRANCH_ADMIN' ? Number(req.auth.branchId) : parsed.data.branchId;
    if (req.auth.role === 'BRANCH_ADMIN' && parsed.data.branchId !== undefined && branch !== parsed.data.branchId) return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Branch administrators can only manage their own branch.' } });
    const p = parsed.data;
    if (req.auth.role === 'BRANCH_ADMIN') {
      if (p.name !== undefined || p.description !== undefined || p.category !== undefined || p.isVegetarian !== undefined) return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Branch administrators can only change branch pricing and availability.' } });
      const visible = await pool.query('SELECT 1 FROM menu_items m WHERE m.id=$1 AND (m.is_global OR EXISTS (SELECT 1 FROM branch_menu_items own WHERE own.menu_item_id=m.id AND own.branch_id=$2))', [req.params.id, branch]);
      if (!visible.rowCount) return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Product is not assigned to your branch.' } });
      const found = await pool.query('SELECT id,name,description,category,is_vegetarian,is_available,image_url FROM menu_items WHERE id=$1', [req.params.id]);
      if (!found.rowCount) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Menu item not found.' } });
      if (p.priceCents !== undefined) await pool.query('INSERT INTO branch_menu_items(branch_id,menu_item_id,price_override_cents) VALUES($1,$2,$3) ON CONFLICT(branch_id,menu_item_id) DO UPDATE SET price_override_cents=EXCLUDED.price_override_cents', [branch, req.params.id, p.priceCents]);
      const effective = await pool.query('SELECT m.id,m.name,m.description,m.category,COALESCE(bm.price_override_cents,m.price_cents) AS price_cents,m.is_vegetarian,COALESCE(bm.is_available,m.is_available) AS is_available,m.image_url FROM menu_items m LEFT JOIN branch_menu_items bm ON bm.menu_item_id=m.id AND bm.branch_id=$2 WHERE m.id=$1', [req.params.id, branch]);
      return res.json({ menuItem: effective.rows[0] });
    }
    if (branch && p.priceCents !== undefined && !p.name && p.description === undefined && !p.category && p.isVegetarian === undefined) {
      const found = await pool.query('SELECT id,name,description,category,is_vegetarian,is_available,image_url FROM menu_items WHERE id=$1',[req.params.id]);
      if (!found.rowCount) return res.status(404).json({error:{code:'NOT_FOUND',message:'Menu item not found.'}});
      await pool.query('INSERT INTO branch_menu_items(branch_id,menu_item_id,price_override_cents) VALUES($1,$2,$3) ON CONFLICT(branch_id,menu_item_id) DO UPDATE SET price_override_cents=EXCLUDED.price_override_cents',[branch,req.params.id,p.priceCents]);
      return res.json({menuItem:{...found.rows[0],price_cents:p.priceCents}});
    }
    const result = await pool.query(`UPDATE menu_items SET name=COALESCE($1,name),description=COALESCE($2,description),category=COALESCE($3,category),price_cents=CASE WHEN $4 THEN $5 ELSE price_cents END,is_vegetarian=COALESCE($6,is_vegetarian),dietary_type=CASE WHEN $6 IS NULL THEN dietary_type WHEN $6 THEN 'VEG' ELSE 'NON_VEG' END WHERE id=$7 RETURNING id,name,description,category,price_cents,is_vegetarian,is_available,image_url`, [p.name ?? null,p.description ?? null,p.category ?? null,p.priceCents !== undefined,p.priceCents ?? null,p.isVegetarian ?? null,req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Menu item not found.' } });
    if (branch && p.priceCents !== undefined) await pool.query('INSERT INTO branch_menu_items(branch_id,menu_item_id,price_override_cents) VALUES($1,$2,$3) ON CONFLICT(branch_id,menu_item_id) DO UPDATE SET price_override_cents=EXCLUDED.price_override_cents', [branch, req.params.id, p.priceCents]);
    return res.json({ menuItem: result.rows[0] });
  }));

  router.delete('/admin/menu/:id', authenticate, requireAdmin, asyncRoute(async (req, res) => {
    if (req.auth.role === 'BRANCH_ADMIN') return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Only the owner can delete products.' } });
    const result = await pool.query('DELETE FROM menu_items WHERE id=$1 RETURNING id', [req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Menu item not found.' } });
    return res.json({ deleted: true });
  }));

  router.post('/admin/menu/:id/image', authenticate, requireAdmin, imageUpload, asyncRoute(async (req, res) => {
    if (req.auth.role === 'BRANCH_ADMIN') return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Only the owner can change master product images.' } });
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
    let result;
    if (req.auth.role === 'BRANCH_ADMIN') {
      const item = await pool.query('SELECT id FROM menu_items WHERE id=$1', [req.params.id]);
      if (!item.rowCount) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Menu item not found.' } });
      const visible = await pool.query('SELECT 1 FROM menu_items m WHERE m.id=$1 AND (m.is_global OR EXISTS (SELECT 1 FROM branch_menu_items own WHERE own.menu_item_id=m.id AND own.branch_id=$2))', [req.params.id, req.auth.branchId]);
      if (!visible.rowCount) return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Product is not assigned to your branch.' } });
      result = await pool.query('INSERT INTO branch_menu_items(branch_id,menu_item_id,is_available) VALUES($3,$2,$1) ON CONFLICT(branch_id,menu_item_id) DO UPDATE SET is_available=EXCLUDED.is_available RETURNING menu_item_id AS id,is_available', [parsed.data.isAvailable, req.params.id, req.auth.branchId]);
    } else result = await pool.query('UPDATE menu_items SET is_available = $1 WHERE id = $2 RETURNING id, name, is_available', [parsed.data.isAvailable, req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Menu item not found.' } });
    return res.json({ menuItem: result.rows[0] });
  }));

  router.patch('/admin/orders/:id/status', authenticate, requireAdmin, asyncRoute(async (req, res) => {
    if (!idSchema.safeParse(req.params.id).success) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Order ID is invalid.' } });
    const parsed = z.object({ status: z.enum(['CONFIRMED', 'PREPARING', 'READY_FOR_PICKUP', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED']) }).strict().safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Request body is invalid.', details: parsed.error.flatten() } });
    const transitions = { CONFIRMED: ['PENDING_PAYMENT'], PREPARING: ['CONFIRMED'], READY_FOR_PICKUP: ['PREPARING'], OUT_FOR_DELIVERY: ['READY_FOR_PICKUP'], DELIVERED: ['OUT_FOR_DELIVERY'], CANCELLED: ['PENDING_PAYMENT', 'CONFIRMED', 'PREPARING', 'READY_FOR_PICKUP', 'OUT_FOR_DELIVERY'] };
    const client = await pool.connect();
    let updatedOrder;
    try {
      await client.query('BEGIN');
      const current = await client.query(`SELECT o.*,b.lat AS branch_lat,b.lng AS branch_lng,b.address AS branch_address
        FROM orders o LEFT JOIN branches b ON b.id=o.branch_id WHERE o.id=$1 FOR UPDATE OF o`, [req.params.id]);
      if (!current.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Order not found.' } }); }
      const order = current.rows[0];
      if (req.auth.role === 'BRANCH_ADMIN' && String(req.auth.branchId) !== String(order.branch_id)) { await client.query('ROLLBACK'); return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Branch administrators can only update their own orders.' } }); }

      if (parsed.data.status === 'READY_FOR_PICKUP' && order.delivery_mode === 'RAPIDO' && Number(order.distance_km) > 2) {
        const paid = await client.query("SELECT 1 FROM payments WHERE order_id=$1 AND status='PAID'", [req.params.id]);
        if (!paid.rowCount) { await client.query('ROLLBACK'); return res.status(409).json({ error: { code: 'PAYMENT_REQUIRED', message: 'Rapido delivery can only be booked after customer payment is confirmed.' } }); }
      }
      // Repeated delivery-state requests are safe retries. The locked order row
      // serializes concurrent requests before we inspect the unique delivery row.
      if (parsed.data.status === 'READY_FOR_PICKUP' && order.status === 'READY_FOR_PICKUP') {
        await client.query('COMMIT');
        return res.json({ order: { id: order.id, status: order.status, updated_at: order.updated_at } });
      }
      if (!transitions[parsed.data.status].includes(order.status)) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: { code: 'INVALID_TRANSITION', message: `Cannot move an order from ${order.status} to ${parsed.data.status}.` } });
      }
      if (parsed.data.status === 'CONFIRMED') {
        const paid = await client.query("SELECT 1 FROM payments WHERE order_id=$1 AND status='PAID'", [req.params.id]);
        if (!paid.rowCount) { await client.query('ROLLBACK'); return res.status(409).json({ error: { code: 'PAYMENT_REQUIRED', message: 'A paid payment is required before confirmation.' } }); }
      }

      if (parsed.data.status === 'READY_FOR_PICKUP' && order.delivery_mode === 'RAPIDO' && Number(order.distance_km) > 2 && order.status === 'PREPARING') {
        const existing = await client.query('SELECT id FROM deliveries WHERE order_id=$1 FOR UPDATE', [req.params.id]);
        if (!existing.rowCount) {
          let delivery;
          try {
            delivery = await config.deliveryProvider.createBooking({
              pickup: { lat: Number(order.branch_lat), lng: Number(order.branch_lng), address: order.branch_address },
              drop: { lat: Number(order.customer_lat), lng: Number(order.customer_lng), address: order.customer_address },
              idempotencyKey: `tasty-bites-order-${order.id}`
            });
          } catch (error) { metrics.deliveryBookings.inc({ status: 'FAILED' }); throw error; }
          await client.query(`INSERT INTO deliveries (order_id,provider,external_booking_id,rider_name,rider_phone,tracking_url,status)
            VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [req.params.id, config.DELIVERY_PROVIDER, delivery.externalBookingId, delivery.riderName, delivery.riderPhone, delivery.trackingUrl, delivery.status]);
          metrics.deliveryBookings.inc({ status: 'CREATED' });
        }
      }
      if (parsed.data.status === 'CANCELLED') {
        const booking = await client.query('SELECT external_booking_id FROM deliveries WHERE order_id=$1 AND external_booking_id IS NOT NULL FOR UPDATE', [req.params.id]);
        if (booking.rowCount) await config.deliveryProvider.cancelBooking(booking.rows[0].external_booking_id);
      }
      const updated = await client.query(`UPDATE orders SET status=$1,delivered_at=CASE WHEN $1='DELIVERED' THEN COALESCE(delivered_at,now()) ELSE delivered_at END,updated_at=now() WHERE id=$2 RETURNING id,status,updated_at,delivered_at`, [parsed.data.status, req.params.id]);
      const deliveryStatus = { OUT_FOR_DELIVERY: 'PICKED_UP', DELIVERED: 'DELIVERED', CANCELLED: 'CANCELLED' }[parsed.data.status];
      if (deliveryStatus) await client.query('UPDATE deliveries SET status=$1,updated_at=now() WHERE order_id=$2', [deliveryStatus, req.params.id]);
      await client.query('COMMIT');
      updatedOrder = updated.rows[0];
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { client.release(); }
    io.emit('order:status', updatedOrder);
    return res.json({ order: updatedOrder });
  }));

  return router;
}

module.exports = { createApiRouter };
