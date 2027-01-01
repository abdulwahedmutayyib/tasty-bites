'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const jwt = require('jsonwebtoken');
const { createApp } = require('../src/app');
const { createLocalMenuImageStorage } = require('../src/services/menuImageStorage');

test('menu image routes authenticate, validate and safely serve stored files', async (t) => {
  const uploadDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tasty-menu-upload-test-'));
  const config = {
    JWT_SECRET: 'unit-test-secret-that-is-long-enough-123',
    JWT_ISSUER: 'tasty-bites-api', JWT_AUDIENCE: 'tasty-bites-admin',
    corsOrigins: [], RATE_LIMIT_WINDOW_MS: 60000, RATE_LIMIT_MAX: 100, ORDER_RATE_LIMIT_MAX: 20,
    UPLOAD_DIR: uploadDir
  };
  let imageUrl = null;
  const menuItem = {
    id: '1', name: 'Test Burger', description: 'Test item', category: 'Burgers & Wraps',
    price_cents: 1000, is_vegetarian: true, is_available: true
  };
  const pool = {
    async query(sql, values = []) {
      if (sql.includes('UPDATE menu_items SET image_url')) {
        imageUrl = values[0];
        return { rowCount: 1, rows: [{ ...menuItem, image_url: imageUrl }] };
      }
      if (sql.includes('FROM menu_items m') && sql.includes('ORDER BY m.id')) {
        return { rowCount: 1, rows: [{ ...menuItem, image_url: imageUrl }] };
      }
      if (sql.includes('INSERT INTO menu_items')) {
        return { rowCount: 1, rows: [{ ...menuItem, image_url: values[5] }] };
      }
      throw new Error(`Unexpected SQL in upload test: ${sql}`);
    }
  };
  const { app } = createApp({
    pool, io: { emit() {} }, config,
    menuImageStorage: createLocalMenuImageStorage({ uploadDir })
  });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(uploadDir, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const token = jwt.sign({ sub: 'test-admin', role: 'ADMIN' }, config.JWT_SECRET, {
    issuer: config.JWT_ISSUER, audience: config.JWT_AUDIENCE, expiresIn: '10m'
  });
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+iZ+wAAAAASUVORK5CYII=', 'base64');
  async function upload(bytes, filename, type, authorization = token) {
    const form = new FormData();
    form.append('image', new Blob([bytes], { type }), filename);
    return fetch(`${baseUrl}/api/admin/menu/1/image`, {
      method: 'POST',
      headers: authorization ? { Authorization: `Bearer ${authorization}` } : {},
      body: form
    });
  }

  assert.equal((await upload(png, 'dish.png', 'image/png', '')).status, 401);
  for (const [filename, type] of [
    ['dish.txt', 'text/plain'], ['dish.exe', 'application/octet-stream'], ['dish.svg', 'image/svg+xml']
  ]) {
    assert.equal((await upload(Buffer.from('not an image'), filename, type)).status, 400);
  }
  assert.equal((await upload(Buffer.alloc(5 * 1024 * 1024 + 1), 'large.png', 'image/png')).status, 413);

  const response = await upload(png, 'untrusted-client-filename.png', 'image/png');
  assert.equal(response.status, 200);
  const { menuItem: updated } = await response.json();
  assert.match(updated.image_url, /^\/uploads\/menu\/[0-9a-f-]{36}\.png$/);
  assert.equal(imageUrl, updated.image_url);

  const stored = await fetch(new URL(updated.image_url, baseUrl));
  assert.equal(stored.status, 200);
  assert.equal(stored.headers.get('content-type'), 'image/png');
  assert.match(stored.headers.get('content-disposition'), /^inline;/i);
  assert.match(stored.headers.get('cache-control'), /immutable/);
  assert.match(stored.headers.get('x-content-type-options'), /nosniff/i);
  assert.equal((await stored.arrayBuffer()).byteLength, png.length);

  let latestImageUrl = updated.image_url;
  for (const [filename, type, bytes] of [
    ['valid.jpg', 'image/jpeg', Buffer.from([0xff, 0xd8, 0xff, 0xd9])],
    ['valid.webp', 'image/webp', Buffer.from('RIFF0000WEBP', 'ascii')]
  ]) {
    const valid = await upload(bytes, filename, type);
    assert.equal(valid.status, 200);
    const saved = await valid.json();
    latestImageUrl = saved.menuItem.image_url;
    assert.match(saved.menuItem.image_url, new RegExp(`\\.${filename.endsWith('.jpg') ? 'jpg' : 'webp'}$`));
    assert.equal((await fetch(new URL(saved.menuItem.image_url, baseUrl))).status, 200);
  }

  const menu = await fetch(`${baseUrl}/api/admin/menu`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal((await menu.json()).menuItems[0].image_url, latestImageUrl);
});
