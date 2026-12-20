// A LINK ANYONE CAN PUT ONE FILE TO, straight into an S3 bucket — a workflow
// emails it to a supplier, a partner's system sends its export with it. The
// server signs (lib/s3/presign.js uploadLink); the bytes never pass through it.
//
// The link IS the permission: whoever holds it may write that one key until
// it expires, so it is short by default (1 day here, 7 days at most) and the
// key stays inside the connection's folder. Give `bytes` and only a file of
// exactly that size is taken.
var presign = require('../../s3/presign');

module.exports = {
  name: 's3-upload-link',
  // Signing is local and writes nothing, but the link is a permission: not previewed.
  example: { bucket: 'acme-files', key: 'inbox/supplier/prices.csv', method: 'PUT', url: 'https://acme-files.s3.ap-south-1.amazonaws.com/inbox/supplier/prices.csv?X-Amz-Algorithm=AWS4-HMAC-SHA256&…', headers: { 'content-type': 'text/csv' }, bytes: null, expiresAt: '2026-12-16T09:00:00.000Z' },
  description: 'Make a link that uploads one file straight to an S3 bucket with an HTTP PUT (send it the content-type header given). Whoever holds the link may write that key until it expires. Returns { bucket, key, method, url, headers, bytes, expiresAt }.',
  requires: [],   // @aws-sdk/client-s3 and @aws-sdk/s3-request-presigner checked at runtime

  inputSchema: [
    { name: 'connection', type: 'object', required: true, order: 1, system: true,
      description: '{ bucket, region, accessKeyId, secretAccessKey, prefix? } — a saved connection (connectionInfoId), resolved by the host.' },
    { name: 'name', type: 'string', order: 2,
      description: 'The file\'s name in the bucket, e.g. prices.csv: the key is <prefix>/<folder>/<name>.' },
    { name: 'folder', type: 'string', order: 3,
      description: 'A folder under the connection\'s, e.g. {input.supplierId}.' },
    { name: 'key', type: 'string', order: 4,
      description: 'The whole key instead of name and folder; it must be inside the connection\'s folder.' },
    { name: 'contentType', type: 'string', order: 5,
      description: 'The type the sender must send, e.g. text/csv. Default: application/octet-stream.' },
    { name: 'bytes', type: 'number', order: 6, group: 'Link options',
      description: 'Only a file of exactly this many bytes is taken. Default: any size up to 5 GB.' },
    { name: 'expiresIn', type: 'number', default: 86400, order: 7, group: 'Link options',
      description: 'Seconds the link works: default 86400 (1 day), at most 604800 (7 days).' }
  ],
  outputSchema: [
    { name: 'bucket', type: 'string' }, { name: 'key', type: 'string' }, { name: 'method', type: 'string' },
    { name: 'url', type: 'string' }, { name: 'headers', type: 'object' }, { name: 'bytes', type: 'number' },
    { name: 'expiresAt', type: 'string' }
  ],

  execute: async function(ctx) {
    var input = ctx.input || {};
    return presign.uploadLink(input.connection, {
      name: input.name, folder: input.folder, key: input.key, contentType: input.contentType, bytes: input.bytes
    }, { expiresIn: input.expiresIn == null ? 86400 : input.expiresIn });
  }
};
