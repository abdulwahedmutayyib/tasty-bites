'use strict';

const assert = require('node:assert/strict');

const baseUrl = process.env.MENU_IMAGE_TEST_BASE_URL || 'http://127.0.0.1:8088';
const adminToken = process.env.MENU_IMAGE_TEST_ADMIN_TOKEN;
const menuItemId = process.env.MENU_IMAGE_TEST_ITEM_ID;

if (!adminToken || !menuItemId) {
  throw new Error('Set MENU_IMAGE_TEST_ADMIN_TOKEN and MENU_IMAGE_TEST_ITEM_ID to a local admin token and existing menu item ID.');
}
const parsedBase = new URL(baseUrl);
assert(['127.0.0.1', 'localhost', '[::1]'].includes(parsedBase.hostname), 'The upload verification script only runs against a loopback host.');

const samplePng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+iZ+wAAAAASUVORK5CYII=', 'base64');

async function upload(file, filename, type, token = adminToken) {
  const body = new FormData();
  body.append('image', new Blob([file], { type }), filename);
  return fetch(`${baseUrl}/api/admin/menu/${menuItemId}/image`, {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body
  });
}

async function main() {
  const unauthorized = await upload(samplePng, 'dish.png', 'image/png', '');
  assert.equal(unauthorized.status, 401, 'Unauthenticated image upload must return 401.');

  const invalidTypes = [
    ['dish.txt', 'text/plain'],
    ['dish.exe', 'application/octet-stream'],
    ['dish.svg', 'image/svg+xml']
  ];
  for (const [filename, type] of invalidTypes) {
    const response = await upload(Buffer.from('not an image'), filename, type);
    assert.equal(response.status, 400, `${filename} must be rejected with 400.`);
  }

  const oversized = await upload(Buffer.alloc(5 * 1024 * 1024 + 1, 0), 'large.png', 'image/png');
  assert.equal(oversized.status, 413, 'An upload larger than 5 MB must return 413.');

  const uploaded = await upload(samplePng, 'client-controlled-name.png', 'image/png');
  assert.equal(uploaded.status, 200, `Valid PNG upload failed with ${uploaded.status}.`);
  const payload = await uploaded.json();
  assert.match(payload.menuItem.image_url, /^\/uploads\/menu\/[0-9a-f-]{36}\.png$/);

  const stored = await fetch(new URL(payload.menuItem.image_url, baseUrl));
  assert.equal(stored.status, 200, 'Stored image URL must load successfully.');
  assert.equal(stored.headers.get('content-type'), 'image/png');
  assert.match(stored.headers.get('content-disposition') || '', /^inline;/i);
  assert.match(stored.headers.get('cache-control') || '', /immutable/);

  const menu = await fetch(`${baseUrl}/api/admin/menu`, { headers: { Authorization: `Bearer ${adminToken}` } });
  assert.equal(menu.status, 200);
  const menuPayload = await menu.json();
  const updatedItem = menuPayload.menuItems.find((item) => String(item.id) === String(menuItemId));
  assert.equal(updatedItem?.image_url, payload.menuItem.image_url, 'Saved menu item image_url must match the new image.');
  process.stdout.write(`PASS: authorized PNG upload, menu_items.image_url update, public image fetch, invalid type checks and size limit (${payload.menuItem.image_url}).\n`);
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
