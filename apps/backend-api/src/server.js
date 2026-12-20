'use strict';

const http = require('node:http');
const { Pool } = require('pg');
const { createClient } = require('redis');
const { Server } = require('socket.io');
const { loadConfig } = require('./config');
const { createApp } = require('./app');
const { createLocalMenuImageStorage } = require('./services/menuImageStorage');

async function main() {
  const config = loadConfig();
  const pool = new Pool({ connectionString: config.DATABASE_URL, max: 10, idleTimeoutMillis: 30000, connectionTimeoutMillis: 5000 });
  pool.on('error', () => process.stderr.write('Database pool reported an idle client error.\n'));

  const redis = createClient({ url: config.REDIS_URL, socket: { reconnectStrategy: (retries) => Math.min(retries * 100, 3000) } });
  redis.on('error', () => process.stderr.write('Redis connection error.\n'));
  try { await redis.connect(); } catch { process.stderr.write('Redis is unavailable; continuing without a Redis connection.\n'); }

  const server = http.createServer();
  const io = new Server(server, {
    cors: { origin: config.corsOrigins, methods: ['GET', 'POST'] },
    maxHttpBufferSize: 1e5,
    serveClient: false
  });
  io.on('connection', (socket) => {
    socket.on('error', () => socket.disconnect(true));
  });
  const menuImageStorage = createLocalMenuImageStorage({ uploadDir: config.UPLOAD_DIR, publicBaseUrl: config.UPLOAD_PUBLIC_BASE_URL });
  const { app } = createApp({ pool, io, config, menuImageStorage });
  server.on('request', app);

  server.listen(config.PORT, '0.0.0.0', () => process.stdout.write(`Tasty Bites API listening on port ${config.PORT}.\n`));

  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stdout.write(`Received ${signal}; shutting down.\n`);
    const timeout = setTimeout(() => process.exit(1), 10000);
    timeout.unref();
    server.close(async () => {
      io.close();
      await pool.end();
      if (redis.isOpen) await redis.quit().catch(() => {});
      clearTimeout(timeout);
      process.exit(0);
    });
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((error) => {
  process.stderr.write(`Startup failed: ${error.message}\n`);
  process.exitCode = 1;
});
