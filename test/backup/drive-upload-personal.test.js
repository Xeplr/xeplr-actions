// drive-upload into a PERSON'S OWN DRIVE (a Gmail account): the refresh token
// their browser sign-in gave, against a small Google stand-in on this machine
// (the token address and the Drive API). Checks the refresh sign-in, the app's
// folder found or made (once, even for two uploads at once), the upload into
// it, and what each refusal says.
var assert = require('node:assert');
var { test } = require('node:test');
var fs = require('fs');
var path = require('path');
var http = require('http');
var { runAction } = require('../../lib/runner');
var signIn = require('../../lib/signIn');
var upload = require('../../lib/builtins/file/drive-upload');

var root = require('../../lib/dataDir').tenantFolder();
fs.mkdirSync(path.join(root, 'recordings'), { recursive: true });

/** opts: { folders: [{ id, name }], tokenStatus, startStatus, startBody, getFolder } */
function standIn(opts) {
  var o = opts || {};
  var folders = (o.folders || []).slice();
  var seen = [];
  var stored = null;
  var server = http.createServer(function(req, res) {
    var chunks = [];
    req.on('data', function(c) { chunks.push(c); });
    req.on('end', function() {
      var body = Buffer.concat(chunks);
      var u = new URL(req.url, 'http://x');
      seen.push({ method: req.method, path: u.pathname, query: u.searchParams, body: body.toString() });
      res.setHeader('content-type', 'application/json');
      if (u.pathname === '/token') {
        var form = new URLSearchParams(body.toString());
        if (o.tokenStatus) { res.statusCode = o.tokenStatus; return res.end('{"error":"invalid_grant","error_description":"Token has been expired or revoked."}'); }
        var ok = form.get('grant_type') === 'refresh_token' && form.get('refresh_token') === 'refresh-1' &&
          form.get('client_id') === 'client-1' && form.get('client_secret') === 'secret-1';
        if (!ok) { res.statusCode = 400; return res.end('{"error":"invalid_grant"}'); }
        return res.end(JSON.stringify({ access_token: 'tok-p', expires_in: 3600 }));
      }
      if (req.headers.authorization !== 'Bearer tok-p' && u.pathname.indexOf('/session') !== 0) { res.statusCode = 401; return res.end('{}'); }
      if (req.method === 'GET' && u.pathname === '/drive/v3/files') {
        var q = u.searchParams.get('q') || '';
        var m = /^name = '((?:[^'\\]|\\.)*)' and mimeType = 'application\/vnd.google-apps.folder' and trashed = false$/.exec(q);
        assert.ok(m, 'a folder is looked for by its name: ' + q);
        var name = m[1].replace(/\\(.)/g, '$1');
        // A slow answer, so two uploads at once would both look before either makes one.
        return setTimeout(function() { res.end(JSON.stringify({ files: folders.filter(function(f) { return f.name === name; }) })); }, 30);
      }
      if (req.method === 'GET' && u.pathname.indexOf('/drive/v3/files/') === 0) {
        var id = decodeURIComponent(u.pathname.split('/').pop());
        var f = folders.find(function(x) { return x.id === id; });
        if (!f) { res.statusCode = 404; return res.end('{"error":{"message":"File not found"}}'); }
        return res.end(JSON.stringify(Object.assign({ mimeType: 'application/vnd.google-apps.folder' }, f)));
      }
      if (req.method === 'POST' && u.pathname === '/drive/v3/files') {
        var meta = JSON.parse(body.toString());
        assert.equal(meta.mimeType, 'application/vnd.google-apps.folder');
        var made = { id: 'folder-' + (folders.length + 1), name: meta.name };
        folders.push(made);
        return res.end(JSON.stringify(made));
      }
      if (req.method === 'POST' && u.pathname === '/upload/drive/v3/files') {
        if (o.startStatus) { res.statusCode = o.startStatus; return res.end(JSON.stringify(o.startBody || {})); }
        stored = { meta: JSON.parse(body.toString()), size: Number(req.headers['x-upload-content-length']) };
        res.setHeader('location', 'http://127.0.0.1:' + server.address().port + '/session/1');
        return res.end('{}');
      }
      if (req.method === 'PUT' && u.pathname === '/session/1') {
        stored.bytes = body.length;
        return res.end(JSON.stringify({ id: 'file-9', name: stored.meta.name, webViewLink: 'https://drive/file-9' }));
      }
      res.statusCode = 404; res.end('{}');
    });
  });
  return new Promise(function(resolve) {
    server.listen(0, '127.0.0.1', function() {
      var url = 'http://127.0.0.1:' + server.address().port;
      resolve({ url: url, server: server, seen: seen, folders: folders, stored: function() { return stored; } });
    });
  });
}

function conn(s, extra) {
  return Object.assign({
    account: { refreshToken: 'refresh-1', clientId: 'client-1', clientSecret: 'secret-1', tokenUrl: s.url + '/token', email: 'asha@gmail.com' },
    folderName: 'Interview recordings',
    endpoint: s.url
  }, extra);
}

function fresh() { signIn._forgetAll(); }

test('the first upload makes the app\'s folder in their My Drive and puts the file in it', async function() {
  fresh();
  var s = await standIn();
  try {
    fs.writeFileSync(path.join(root, 'recordings', 'one.mp4'), 'y'.repeat(500));
    var res = await runAction(upload, { connection: conn(s), filePath: 'recordings/one.mp4', name: 'Asha — Backend.mp4', contentType: 'video/mp4' });
    assert.equal(res.status, 'success', res.error && res.error.message);
    assert.deepEqual(res.output, { id: 'file-9', name: 'Asha — Backend.mp4', folder: 'folder-1', bytes: 500, webViewLink: 'https://drive/file-9', deleted: false });
    assert.deepEqual(s.folders, [{ id: 'folder-1', name: 'Interview recordings' }]);
    assert.deepEqual(s.stored().meta, { name: 'Asha — Backend.mp4', parents: ['folder-1'] });
    var token = s.seen.find(function(r) { return r.path === '/token'; });
    assert.match(token.body, /grant_type=refresh_token/);

    // The next one finds it: no second folder.
    res = await runAction(upload, { connection: conn(s), filePath: 'recordings/one.mp4' });
    assert.equal(res.status, 'success', res.error && res.error.message);
    assert.equal(res.output.folder, 'folder-1');
    assert.equal(s.folders.length, 1);
  } finally { s.server.close(); }
});

test('two uploads at once make one folder, not two', async function() {
  fresh();
  var s = await standIn();
  try {
    fs.writeFileSync(path.join(root, 'recordings', 'two.mp4'), 'z');
    var both = await Promise.all([
      runAction(upload, { connection: conn(s), filePath: 'recordings/two.mp4' }),
      runAction(upload, { connection: conn(s), filePath: 'recordings/two.mp4' })
    ]);
    both.forEach(function(r) { assert.equal(r.status, 'success', r.error && r.error.message); });
    assert.equal(s.folders.length, 1);
  } finally { s.server.close(); }
});

test('a name with a quote is looked for exactly; no folder name means "Uploads"', async function() {
  fresh();
  var s = await standIn({ folders: [{ id: 'old', name: "Asha's files" }] });
  try {
    assert.match(await upload.checkFolder(conn(s, { folderName: "Asha's files" })), /Signed in as asha@gmail\.com\. Files are saved in "Asha's files" in their My Drive\.$/);
    assert.match(await upload.checkFolder(conn(s, { folderName: '' })), /"Uploads" in their My Drive \(made just now\)\./);
    assert.equal(s.seen.filter(function(r) { return r.path.indexOf('/upload/') === 0; }).length, 0, 'checking uploads nothing');
  } finally { s.server.close(); }
});

test('a folder id given: used as it is; one gone or in the bin is said so', async function() {
  fresh();
  var s = await standIn({ folders: [{ id: 'kept_folder_1', name: 'Kept' }, { id: 'binned_folder', name: 'Old', trashed: true }] });
  try {
    assert.match(await upload.checkFolder(conn(s, { folder: 'kept_folder_1' })), /"Kept" in their My Drive\./);
    await assert.rejects(upload.checkFolder(conn(s, { folder: 'binned_folder' })), /in the bin/);
    await assert.rejects(upload.checkFolder(conn(s, { folder: 'missing_folder' })), function(err) { return err.code === 'FOLDER_NOT_FOUND' && /makes a new one/.test(err.message); });
  } finally { s.server.close(); }
});

test('refusals: a sign-in Google took back, a full Drive, no sign-in, no OAuth client', async function() {
  fresh();
  var s = await standIn({ tokenStatus: 400 });
  try {
    fs.writeFileSync(path.join(root, 'recordings', 'r.mp4'), 'r');
    var res = await runAction(upload, { connection: conn(s), filePath: 'recordings/r.mp4' });
    assert.equal(res.status, 'failed');
    assert.equal(res.error.code, 'SIGN_IN_EXPIRED');
    assert.match(res.error.message, /no longer accepts the sign-in of asha@gmail\.com.*sign in again/);
  } finally { s.server.close(); }

  fresh();
  s = await standIn({ startStatus: 403, startBody: { error: { message: 'quota', errors: [{ reason: 'storageQuotaExceeded' }] } } });
  try {
    res = await runAction(upload, { connection: conn(s), filePath: 'recordings/r.mp4' });
    assert.equal(res.error.code, 'DRIVE_FULL');
    assert.match(res.error.message, /Google Drive of asha@gmail\.com is full/);
  } finally { s.server.close(); }

  res = await runAction(upload, { connection: { account: { clientId: 'c', clientSecret: 's' } }, filePath: 'recordings/r.mp4' });
  assert.equal(res.error.code, 'NOT_SIGNED_IN');
  res = await runAction(upload, { connection: { account: { refreshToken: 'r' } }, filePath: 'recordings/r.mp4' });
  assert.equal(res.error.code, 'SIGN_IN_NOT_SET_UP');
});
