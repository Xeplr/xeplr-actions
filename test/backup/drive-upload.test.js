// drive-upload against a small Google stand-in on this machine: the token
// address (the key file's token_uri) and the Drive API (the connection's
// `endpoint`). Checks the signed sign-in, the resumable upload in pieces, a
// piece that fails being resumed from where Google got to, the refusals.
var assert = require('node:assert');
var { test } = require('node:test');
var fs = require('fs');
var path = require('path');
var http = require('http');
var crypto = require('crypto');
var { runAction } = require('../../lib/runner');
var signIn = require('../../lib/signIn');
var upload = require('../../lib/builtins/file/drive-upload');

var root = require('../../lib/dataDir').tenantFolder();
fs.mkdirSync(path.join(root, 'backups'), { recursive: true });

var pair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
var PRIVATE = pair.privateKey.export({ type: 'pkcs8', format: 'pem' });

function b64json(part) { return JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString()); }

/** opts: { failPieceOnce, folderStatus, folderBody, startStatus, startBody } */
function standIn(opts) {
  var o = opts || {};
  var seen = [];
  var stored = null;
  var received = 0;
  var failed = false;
  var server = http.createServer(function(req, res) {
    var chunks = [];
    req.on('data', function(c) { chunks.push(c); });
    req.on('end', function() {
      var body = Buffer.concat(chunks);
      var u = new URL(req.url, 'http://x');
      seen.push({ method: req.method, path: u.pathname, query: u.searchParams, headers: req.headers, bytes: body.length, body: body });
      res.setHeader('content-type', 'application/json');
      if (u.pathname === '/token') {
        var form = new URLSearchParams(body.toString());
        var parts = String(form.get('assertion') || '').split('.');
        var ok = crypto.verify('RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1]), pair.publicKey,
          Buffer.from(parts[2].replace(/-/g, '+').replace(/_/g, '/'), 'base64'));
        var claims = b64json(parts[1]);
        if (!ok || claims.scope !== upload.SCOPE) { res.statusCode = 400; return res.end('{"error":"invalid_grant"}'); }
        return res.end(JSON.stringify({ access_token: 'tok-1', expires_in: 3600 }));
      }
      if (req.headers.authorization !== 'Bearer tok-1' && u.pathname.indexOf('/session') !== 0) {
        res.statusCode = 401; return res.end('{}');
      }
      if (req.method === 'GET' && u.pathname.indexOf('/drive/v3/files/') === 0) {
        res.statusCode = o.folderStatus || 200;
        return res.end(JSON.stringify(o.folderBody || { id: 'f', name: 'Interviews', mimeType: 'application/vnd.google-apps.folder', driveId: 'd1', capabilities: { canAddChildren: true } }));
      }
      if (req.method === 'POST' && u.pathname === '/upload/drive/v3/files') {
        if (o.startStatus) { res.statusCode = o.startStatus; return res.end(JSON.stringify(o.startBody || {})); }
        stored = { meta: JSON.parse(body.toString()), size: Number(req.headers['x-upload-content-length']), type: req.headers['x-upload-content-type'], data: [] };
        res.setHeader('location', 'http://127.0.0.1:' + server.address().port + '/session/1');
        return res.end('{}');
      }
      if (req.method === 'PUT' && u.pathname === '/session/1') {
        var range = String(req.headers['content-range'] || '');
        var probe = /^bytes \*\/(\d+)$/.exec(range);
        if (probe && Number(probe[1]) > 0) {
          if (received >= stored.size) { res.statusCode = 200; return res.end(JSON.stringify({ id: 'file-1', name: stored.meta.name, webViewLink: 'https://drive/file-1' })); }
          res.statusCode = 308;
          if (received) res.setHeader('range', 'bytes=0-' + (received - 1));
          return res.end();
        }
        var m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range);
        if (m) {
          assert.equal(Number(m[1]), received, 'a piece starts where the last one ended');
          if (o.failPieceOnce && !failed && received > 0) {
            // Google kept half of this piece, then the server failed.
            failed = true;
            var half = Math.floor(body.length / 2);
            stored.data.push(body.subarray(0, half));
            received += half;
            res.statusCode = 503; return res.end('{}');
          }
          stored.data.push(body);
          received += body.length;
        }
        if (received >= stored.size) { res.statusCode = 200; return res.end(JSON.stringify({ id: 'file-1', name: stored.meta.name, webViewLink: 'https://drive/file-1' })); }
        res.statusCode = 308;
        res.setHeader('range', 'bytes=0-' + (received - 1));
        return res.end();
      }
      res.statusCode = 404; res.end('{}');
    });
  });
  return new Promise(function(resolve) {
    server.listen(0, '127.0.0.1', function() {
      var url = 'http://127.0.0.1:' + server.address().port;
      resolve({ seen: seen, server: server, url: url, stored: function() { return stored && Object.assign({}, stored, { data: Buffer.concat(stored.data) }); } });
    });
  });
}

function conn(s, extra) {
  var key = { type: 'service_account', client_email: 'hirix@proj.iam.gserviceaccount.com', private_key: PRIVATE, token_uri: s.url + '/token' };
  return Object.assign({ key: JSON.stringify(key), folder: 'https://drive.google.com/drive/folders/0AFolderId_12345?usp=sharing', endpoint: s.url }, extra);
}

function fresh() { signIn._forgetAll(); }

test('a small file: signed sign-in, one piece, into the folder, deleted after when asked', async function() {
  fresh();
  var s = await standIn();
  try {
    var file = path.join(root, 'backups', 'rec.webm');
    fs.writeFileSync(file, 'x'.repeat(1000));
    var res = await runAction(upload, { connection: conn(s), filePath: 'backups/rec.webm', name: 'Asha — Backend.webm', contentType: 'video/webm', deleteAfter: true });
    assert.equal(res.status, 'success', res.error && res.error.message);
    assert.deepEqual(res.output, { id: 'file-1', name: 'Asha — Backend.webm', folder: '0AFolderId_12345', bytes: 1000, webViewLink: 'https://drive/file-1', deleted: true });
    var st = s.stored();
    assert.deepEqual(st.meta, { name: 'Asha — Backend.webm', parents: ['0AFolderId_12345'] });
    assert.equal(st.type, 'video/webm');
    assert.equal(st.data.length, 1000);
    var start = s.seen.find(function(r) { return r.method === 'POST' && r.path === '/upload/drive/v3/files'; });
    assert.equal(start.query.get('supportsAllDrives'), 'true');
    assert.equal(start.query.get('uploadType'), 'resumable');
    assert.equal(fs.existsSync(file), false);
  } finally { s.server.close(); }
});

test('a large file goes in 8 MB pieces; a piece that fails is resumed from where Google got to', async function() {
  fresh();
  var s = await standIn({ failPieceOnce: true });
  try {
    var size = upload.PIECE * 2 + 12345;
    var data = crypto.randomBytes(size);
    fs.writeFileSync(path.join(root, 'backups', 'big.bin'), data);
    var progress = [];
    var res = await runAction(upload, { connection: conn(s), filePath: 'backups/big.bin' }, { system: { onProgress: function(p) { progress.push(p.bytes); } } });
    assert.equal(res.status, 'success', res.error && res.error.message);
    assert.equal(res.output.bytes, size);
    assert.equal(res.output.name, 'big.bin');
    assert.equal(res.output.deleted, false);
    assert.ok(s.stored().data.equals(data), 'every byte arrived once, in order');
    var probes = s.seen.filter(function(r) { return /^bytes \*\//.test(String(r.headers['content-range'] || '')); });
    assert.equal(probes.length, 1, 'one "where did you get to?" after the failure');
    assert.equal(progress[progress.length - 1], size);
  } finally { s.server.close(); }
});

test('an empty file is uploaded too', async function() {
  fresh();
  var s = await standIn();
  try {
    fs.writeFileSync(path.join(root, 'backups', 'empty.txt'), '');
    var res = await runAction(upload, { connection: conn(s), filePath: 'backups/empty.txt' });
    assert.equal(res.status, 'success', res.error && res.error.message);
    assert.equal(res.output.bytes, 0);
  } finally { s.server.close(); }
});

test('refusals: a folder in My Drive, an unseen folder, a bad key, a bad folder, a file outside', async function() {
  fresh();
  var s = await standIn({ startStatus: 403, startBody: { error: { message: 'quota', errors: [{ reason: 'storageQuotaExceeded' }] } } });
  try {
    fs.writeFileSync(path.join(root, 'backups', 'a.txt'), 'a');
    var res = await runAction(upload, { connection: conn(s), filePath: 'backups/a.txt' });
    assert.equal(res.status, 'failed');
    assert.match(res.error.message, /not in a shared drive/);
  } finally { s.server.close(); }

  fresh();
  s = await standIn({ startStatus: 404 });
  try {
    res = await runAction(upload, { connection: conn(s), filePath: 'backups/a.txt' });
    assert.match(res.error.message, /Content manager/);
  } finally { s.server.close(); }

  res = await runAction(upload, { connection: { key: '{"type":"user"}', folder: '0AFolderId_12345' }, filePath: 'backups/a.txt' });
  assert.match(res.error.message, /not a service account key/);
  res = await runAction(upload, { connection: { key: { type: 'service_account', client_email: 'a@b', private_key: PRIVATE }, folder: 'my folder' }, filePath: 'backups/a.txt' });
  assert.match(res.error.message, /not a folder link/);
  res = await runAction(upload, { connection: { key: { type: 'service_account', client_email: 'a@b', private_key: PRIVATE }, folder: '0AFolderId_12345' }, filePath: '../../etc/passwd' });
  assert.equal(res.status, 'failed');
});

test('checkFolder: a shared-drive folder passes; My Drive and a file are refused; nothing written', async function() {
  fresh();
  var s = await standIn();
  try {
    assert.match(await upload.checkFolder(conn(s)), /can save files in "Interviews"/);
    assert.equal(s.seen.some(function(r) { return r.method !== 'GET' && r.path !== '/token'; }), false);
  } finally { s.server.close(); }
  fresh();
  s = await standIn({ folderBody: { id: 'f', name: 'Mine', mimeType: 'application/vnd.google-apps.folder' } });
  try { await assert.rejects(upload.checkFolder(conn(s)), /My Drive/); } finally { s.server.close(); }
  fresh();
  s = await standIn({ folderBody: { id: 'f', name: 'x.pdf', mimeType: 'application/pdf', driveId: 'd' } });
  try { await assert.rejects(upload.checkFolder(conn(s)), /not a folder/); } finally { s.server.close(); }
});

test('folderIdOf reads a link, an ?id= link and a bare id', function() {
  assert.equal(upload.folderIdOf('https://drive.google.com/drive/u/0/folders/0AbcDEF_123-x'), '0AbcDEF_123-x');
  assert.equal(upload.folderIdOf('https://drive.google.com/open?id=0AbcDEF_123'), '0AbcDEF_123');
  assert.equal(upload.folderIdOf(' 0AbcDEF_123 '), '0AbcDEF_123');
});
