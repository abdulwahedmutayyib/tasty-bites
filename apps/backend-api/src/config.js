'use strict';

const { z } = require('zod');

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().url().default('redis://localhost:6379'),
  CORS_ORIGINS: z.string().default('http://localhost:3000,http://localhost:3001'),
  JWT_SECRET: z.string().min(32),
  JWT_ISSUER: z.string().min(1).default('tasty-bites-api'),
  JWT_AUDIENCE: z.string().min(1).default('tasty-bites-admin'),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1000).default(60000),
  RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(100),
  ORDER_RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(20),
  UPLOAD_DIR: z.string().min(1).default('/app/uploads/menu'),
  UPLOAD_PUBLIC_BASE_URL: z.string().default('').refine((value) => {
    if (!value) return true;
    try { return ['http:', 'https:'].includes(new URL(value).protocol); } catch { return false; }
  }, 'UPLOAD_PUBLIC_BASE_URL must be an HTTP(S) URL when set.'),
  UPLOAD_STORAGE: z.enum(['local']).default('local'),
  DELIVERY_RATE_CENTS_PER_KM: z.coerce.number().int().min(0).default(2500),
  EXTRA_KM_RATE_CENTS: z.coerce.number().int().min(0).default(2500),
  RAPIDO_BASE_SURCHARGE_CENTS: z.coerce.number().int().min(0).default(0),
  PAYMENT_MODE: z.enum(['mock', 'razorpay']).default('mock'),
  RAZORPAY_KEY_ID: z.string().default(''),
  RAZORPAY_KEY_SECRET: z.string().default(''),
  PAYMENT_WEBHOOK_SECRET: z.string().default(''),
  DELIVERY_PROVIDER: z.enum(['mock', 'rapido']).default('mock'),
  DELIVERY_PROVIDER_ORDER: z.string().default('RAPIDO'),
  DELIVERY_PROVIDER_TIMEOUT_MS: z.coerce.number().int().min(100).max(300000).default(60000),
  RAPIDO_API_KEY: z.string().default(''),
  RAPIDO_API_TOKEN: z.string().default(''),
  RAPIDO_API_BASE_URL: z.string().default(''),
  RAPIDO_WEBHOOK_SECRET: z.string().default(''),
  PROVIDER_2_WEBHOOK_SECRET: z.string().default(''),
  PROVIDER_3_WEBHOOK_SECRET: z.string().default(''),
  S3_BUCKET: z.string().default(''),
  S3_REGION: z.string().default('')
});

function loadConfig(env = process.env) {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const names = parsed.error.issues.map((issue) => issue.path.join('.')).join(', ');
    throw new Error(`Invalid or missing environment configuration: ${names}`);
  }
  const config = parsed.data;
  if (config.NODE_ENV === 'production') {
    const placeholder = (value) => !value || /change[-_ ]?me|placeholder|example|local[-_ ]mock|your[-_ ]|^test(?:[-_ ].*)?$|^dummy(?:[-_ ].*)?$|^secret$/i.test(value);
    const missing = ['PAYMENT_WEBHOOK_SECRET', 'RAZORPAY_KEY_SECRET'].filter((key) => placeholder(config[key]));
    if (config.DELIVERY_PROVIDER === 'rapido' && placeholder(config.RAPIDO_WEBHOOK_SECRET)) missing.push('RAPIDO_WEBHOOK_SECRET');
    if (missing.length) throw new Error(`Production payment secrets are missing or placeholders: ${missing.join(', ')}`);
  }
  const corsOrigins = config.CORS_ORIGINS.split(',').map((origin) => origin.trim()).filter(Boolean);
  if (corsOrigins.some((origin) => origin === '*' || !/^https?:\/\//.test(origin))) {
    throw new Error('CORS_ORIGINS must contain explicit HTTP(S) origins and cannot contain wildcards');
  }
  return { ...config, corsOrigins };
}

module.exports = { loadConfig };
