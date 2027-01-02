'use strict';

const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const path = require('node:path');
const client = require('prom-client');
const { Counter, Histogram, Gauge } = client;
const { createApiRouter } = require('./routes/api');

function getOrCreateMetric(name, Metric, options) {
  return client.register.getSingleMetric(name) || new Metric(options);
}

const metrics = {
  requests: getOrCreateMetric('http_requests_total', Counter, { name: 'http_requests_total', help: 'HTTP requests', labelNames: ['method', 'route', 'status_code'] }),
  duration: getOrCreateMetric('http_request_duration_seconds', Histogram, { name: 'http_request_duration_seconds', help: 'HTTP request duration in seconds', labelNames: ['method', 'route', 'status_code'], buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5] }),
  orders: getOrCreateMetric('orders_created_total', Counter, { name: 'orders_created_total', help: 'Successfully created customer orders' }),
  activeOrders: getOrCreateMetric('active_orders', Gauge, { name: 'active_orders', help: 'Orders not yet delivered or cancelled' }),
  paymentWebhooks: getOrCreateMetric('payment_webhook_outcomes_total', Counter, { name: 'payment_webhook_outcomes_total', help: 'Payment webhook outcomes', labelNames: ['outcome'] }),
  deliveryBookings: getOrCreateMetric('delivery_booking_outcomes_total', Counter, { name: 'delivery_booking_outcomes_total', help: 'Delivery booking outcomes', labelNames: ['status'] }),
  ordersByBranch: getOrCreateMetric('orders_by_branch_total', Counter, { name: 'orders_by_branch_total', help: 'Created orders by branch, dietary type and delivery mode', labelNames: ['branch_id', 'dietary_type', 'delivery_mode'] })
};
client.collectDefaultMetrics();

function createApp({ pool, io, config, menuImageStorage }) {
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(helmet());
  app.use(cors({
    origin(origin, callback) {
      if (!origin || config.corsOrigins.includes(origin)) return callback(null, true);
      return callback(new Error('Origin not allowed'));
    },
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    maxAge: 600
  }));
  app.use('/api/payments/webhook', express.raw({ type: 'application/json', limit: '32kb' }));
  app.use('/api/webhooks', express.raw({ type: 'application/json', limit: '32kb' }));
  app.use(express.json({ limit: '32kb', strict: true, type: 'application/json' }));
  app.use((req, res, next) => {
    const end = metrics.duration.startTimer();
    res.on('finish', () => {
      const route = req.route?.path ? `${req.baseUrl}${req.route.path}` : req.path.startsWith('/api/') ? '/api/*' : req.path;
      metrics.requests.inc({ method: req.method, route, status_code: String(res.statusCode) });
      end({ method: req.method, route, status_code: String(res.statusCode) });
    });
    next();
  });
  app.use('/api', require('express-rate-limit').rateLimit({
    windowMs: config.RATE_LIMIT_WINDOW_MS, limit: config.RATE_LIMIT_MAX,
    standardHeaders: 'draft-7', legacyHeaders: false,
    message: { error: { code: 'RATE_LIMITED', message: 'Too many requests. Please retry later.' } }
  }));

  app.get('/health', async (req, res) => {
    try {
      await pool.query('SELECT 1');
      res.status(200).json({ status: 'ok', dependencies: { database: 'ok' } });
    } catch {
      res.status(503).json({ status: 'unavailable', dependencies: { database: 'unavailable' } });
    }
  });
  app.get('/uploads/menu/:filename', (req, res, next) => {
    const filename = req.params.filename;
    const match = /^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.(jpg|png|webp)$/.exec(filename);
    if (!match) return res.status(404).end();
    const contentTypes = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
    res.set({
      'Content-Type': contentTypes[match[2]],
      'Content-Disposition': `inline; filename="${filename}"`,
      'Cache-Control': 'public, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff'
    });
    return res.sendFile(path.basename(filename), { root: path.resolve(config.UPLOAD_DIR), dotfiles: 'deny' }, (error) => {
      if (error && !res.headersSent) next(error);
    });
  });
  app.get('/metrics', async (req, res, next) => {
    try {
      const result = await pool.query("SELECT count(*)::integer AS count FROM orders WHERE status NOT IN ('DELIVERED', 'CANCELLED')");
      metrics.activeOrders.set(result.rows[0].count);
      res.set('Content-Type', require('prom-client').register.contentType);
      res.end(await require('prom-client').register.metrics());
    } catch (error) { next(error); }
  });
  const { createDeliveryProvider } = require('./services/deliveryProvider');
  const { createPaymentGateway } = require('./services/paymentGateway');
  config.deliveryProvider ||= createDeliveryProvider({ mode: config.DELIVERY_PROVIDER, apiKey: config.RAPIDO_API_KEY, apiToken: config.RAPIDO_API_TOKEN, baseUrl: config.RAPIDO_API_BASE_URL, providerOrder: config.DELIVERY_PROVIDER_ORDER || 'RAPIDO' });
  config.paymentGateway ||= createPaymentGateway(config);
  app.use('/api', createApiRouter({ pool, io, config, metrics, menuImageStorage }));
  app.use((req, res) => res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Resource not found.' } }));
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error.type === 'entity.too.large') return res.status(413).json({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body is too large.' } });
    if (error.type === 'entity.parse.failed') return res.status(400).json({ error: { code: 'INVALID_JSON', message: 'Request body must contain valid JSON.' } });
    if (error.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: { code: 'UPLOAD_TOO_LARGE', message: 'Image uploads must be 5 MB or smaller.' } });
    if (error instanceof require('multer').MulterError) return res.status(400).json({ error: { code: 'INVALID_UPLOAD', message: 'The multipart image upload is invalid.' } });
    if (error.code === 'INVALID_IMAGE_TYPE' || error.code === 'INVALID_IMAGE') return res.status(400).json({ error: { code: error.code, message: error.message } });
    if (error.message === 'Origin not allowed') return res.status(403).json({ error: { code: 'CORS_REJECTED', message: 'Origin is not allowed.' } });
    const status = Number.isInteger(error.status) && error.status >= 400 && error.status < 500 ? error.status : 500;
    if (status >= 500) req.log?.error?.({ err: error }, 'Unhandled request error');
    const response = { error: { code: status === 500 ? 'INTERNAL_ERROR' : (error.code || 'REQUEST_ERROR'), message: status === 500 ? 'An internal error occurred.' : error.message } };
    if (error.details && status < 500) response.error.details = error.details;
    return res.status(status).json(response);
  });
  return { app, metrics };
}

module.exports = { createApp };
