'use strict';

const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const imageTypes = new Map([
  ['image/jpeg', { extension: 'jpg', signature: (buffer) => buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff }],
  ['image/png', { extension: 'png', signature: (buffer) => buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) }],
  ['image/webp', { extension: 'webp', signature: (buffer) => buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP' }]
]);

function inspectImage(buffer, declaredType) {
  const image = imageTypes.get(declaredType);
  if (!image || !image.signature(buffer)) {
    const error = new Error('Upload a valid JPEG, PNG, or WebP image.');
    error.status = 400;
    error.code = 'INVALID_IMAGE';
    throw error;
  }
  return { extension: image.extension, contentType: declaredType };
}

function createLocalMenuImageStorage({ uploadDir, publicBaseUrl = '' }) {
  const root = path.resolve(uploadDir);

  return {
    async store({ buffer, contentType }) {
      const image = inspectImage(buffer, contentType);
      await fs.mkdir(root, { recursive: true, mode: 0o750 });
      const filename = `${randomUUID()}.${image.extension}`;
      const destination = path.join(root, filename);
      await fs.writeFile(destination, buffer, { flag: 'wx', mode: 0o640 });
      const key = filename;
      const relativeUrl = `/uploads/menu/${filename}`;
      const url = publicBaseUrl ? `${publicBaseUrl.replace(/\/$/, '')}${relativeUrl}` : relativeUrl;
      return { key, url };
    },

    async remove(key) {
      if (!/^[0-9a-f-]{36}\.(jpg|png|webp)$/.test(key)) return;
      await fs.rm(path.join(root, key), { force: true });
    }
  };
}

module.exports = { createLocalMenuImageStorage, inspectImage };
