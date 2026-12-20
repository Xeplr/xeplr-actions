// A LINK THAT DOWNLOADS ONE FILE straight from an S3 bucket — a workflow
// emails last night's export, a report's file goes to someone without an
// account. Signed here (lib/s3/presign.js downloadLink); the key needs
// s3:GetObject on that file. Whoever holds the link may read it until it expires.
var presign = require('../../s3/presign');

module.exports = {
  name: 's3-download-link',
  example: { bucket: 'acme-files', key: 'exports/sales-2026-12-15.xlsx', method: 'GET', url: 'https://acme-files.s3.ap-south-1.amazonaws.com/exports/sales-2026-12-15.xlsx?X-Amz-Algorithm=AWS4-HMAC-SHA256&…', expiresAt: '2026-12-16T09:00:00.000Z' },
  description: 'Make a link that downloads one file from an S3 bucket. Whoever holds the link may read that file until it expires. Returns { bucket, key, method, url, expiresAt }.',
  requires: [],   // @aws-sdk/client-s3 and @aws-sdk/s3-request-presigner checked at runtime

  inputSchema: [
    { name: 'connection', type: 'object', required: true, order: 1, system: true,
      description: '{ bucket, region, accessKeyId, secretAccessKey, prefix? } — a saved connection (connectionInfoId), resolved by the host.' },
    { name: 'key', type: 'string', order: 2,
      description: 'The file\'s key, inside the connection\'s folder, e.g. {steps.upload.key}.' },
    { name: 'name', type: 'string', order: 3,
      description: 'Instead of key: the file\'s name, the key being <prefix>/<folder>/<name>.' },
    { name: 'folder', type: 'string', order: 4,
      description: 'With name: a folder under the connection\'s.' },
    { name: 'fileName', type: 'string', order: 5, group: 'Link options',
      description: 'The name the browser saves it as. Default: the key\'s last part.' },
    { name: 'expiresIn', type: 'number', default: 86400, order: 6, group: 'Link options',
      description: 'Seconds the link works: default 86400 (1 day), at most 604800 (7 days).' }
  ],
  outputSchema: [
    { name: 'bucket', type: 'string' }, { name: 'key', type: 'string' }, { name: 'method', type: 'string' },
    { name: 'url', type: 'string' }, { name: 'expiresAt', type: 'string' }
  ],

  execute: async function(ctx) {
    var input = ctx.input || {};
    return presign.downloadLink(input.connection, {
      key: input.key, name: input.name, folder: input.folder, fileName: input.fileName
    }, { expiresIn: input.expiresIn == null ? 86400 : input.expiresIn });
  }
};
