// drive-upload-link against a small Google stand-in on this machine: both
// kinds of Drive connection open a resumable session (the page's origin, the
// type and size passed on), only the address comes back, no file bytes go
// through; fileNamed finds the sent file; every refusal is said in words.
var assert = require('node:assert');
var { test } = require('node:test');
var http = require('http');
var crypto = require('crypto');
var { runAction } = require('../../lib/runner');
var signIn = require('../../lib/signIn');
var builtins = require('../../lib/builtins');
var link = require('../../lib/builtins/file/drive-upload-link');

var pair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
var PRIVATE = pair.privateKey.export({ type: 'pkcs8', format: 'pem' });

/** opts: { startStatus, files } */
function standIn(opts) {
  var o = opts || {};
  var seen = [];
  var server = http.createServer(function(req, res) {
    var chunks = [];
    req.on('data', function(c) { chunks.push(c); });
    req.on('end', function() {
      var body = Buffer.concat(chunks);
      var u = new URL(req.url, 'http://x');
      seen.push({ method: req.method, path: u.pathname, query: u.searchParams, headers: req.headers, body: body.toString() });
      res.setHeader('content-type', 'application/json');
      if (u.pathname === '/token') {
        var form = new URLSearchParams(body.toString());
        if (form.get('grant_type') === 'refresh_token' && form.get('refresh_token') !== 'refresh-1') { res.statusCode = 400; return res.end('{"error":"invalid_grant"}'); }
        return res.end(JSON.stringify({ access_token: 'tok-1', expires_in: 3600 }));
      }
      if (req.headers.authorization !== 'Bearer tok-1') { res.statusCode = 401; return res.end('{}'); }
      if (req.method === 'GET' && u.pathname === '/drive/v3/files') {
        var q = u.searchParams.get('q') || '';
        if (/mimeType='application\/vnd.google-apps.folder'/.test(q)) return res.end(JSON.stringify({ files: [{ id: 'my-folder', name: 'Hirix Recordings' }] }));
        return res.end(JSON.stringify({ files: o.files || [] }));
      }
      if (req.method === 'POST' && u.pathname === '/upload/drive/v3/files') {
        if (o.startStatus) { res.statusCode = o.startStatus; return res.end('{"error":{"message":"no"}}'); }
        res.setHeader('location', 'http://127.0.0.1:' + server.address().port + '/session/1?upload_id=abc');
        return res.end('{}');
      }
      res.statusCode = 404; res.end('{}');
    });
  });
  return new Promise(function(resolve) {
    server.listen(0, '127.0.0.1', function() {
      resolve({ seen: seen, server: server, url: 'http://127.0.0.1:' + server.address().port });
    });
  });
}

function serviceAccount(s) {
  var key = { type: 'service_account', client_email: 'hirix@proj.iam.gserviceaccount.com', private_key: PRIVATE, token_uri: s.url + '/token' };
  return { key: JSON.stringify(key), folder: 'https://drive.google.com/drive/folders/0AFolderId_12345', endpoint: s.url };
}
function signedIn(s) {
  return { clientId: 'client-1', clientSecret: 'secret-1', refreshToken: 'refresh-1', folderName: 'Hirix Recordings', endpoint: s.url, tokenUrl: s.url + '/token' };
}
function starts(s) { return s.seen.filter(function(r) { return r.method === 'POST' && r.path === '/upload/drive/v3/files'; }); }
function fresh() { signIn._forgetAll(); }

test('it is a built-in, named drive-upload-link', function() {
  assert.equal(builtins.driveUploadLink, link);
  assert.equal(link.name, 'drive-upload-link');
  assert.equal(link.inputSchema.find(function(f) { return f.name === 'connection'; }).system, true);
});

test('a service account: the session is opened with the page\'s origin, type and size; only the address comes back', async function() {
  fresh();
  var s = await standIn();
  try {
    var before = Date.now();
    var res = await runAction(link, { connection: serviceAccount(s), name: 'Asha — Backend.webm', contentType: 'video/webm', origin: 'https://intervw.xeplr.com/', bytes: 6000000 });
    assert.equal(res.status, 'success', res.error && res.error.message);
    var out = res.output;
    assert.equal(out.method, 'PUT');
    assert.equal(out.url, s.url + '/session/1?upload_id=abc');
    assert.deepEqual(out.headers, { 'content-type': 'video/webm' });
    assert.equal(out.name, 'Asha — Backend.webm');
    assert.equal(out.folder, '0AFolderId_12345');
    assert.equal(out.bytes, 6000000);
    var week = new Date(out.expiresAt).getTime() - before;
    assert.ok(week >= 7 * 864e5 && week < 7 * 864e5 + 60000, 'Google keeps a session a week');
    var start = starts(s);
    assert.equal(start.length, 1);
    assert.equal(start[0].headers.origin, 'https://intervw.xeplr.com', 'the page\'s origin, nothing after it');
    assert.equal(start[0].headers['x-upload-content-type'], 'video/webm');
    assert.equal(start[0].headers['x-upload-content-length'], '6000000');
    assert.equal(start[0].query.get('supportsAllDrives'), 'true');
    assert.deepEqual(JSON.parse(start[0].body), { name: 'Asha — Backend.webm', parents: ['0AFolderId_12345'] });
    assert.equal(s.seen.filter(function(r) { return r.method === 'PUT'; }).length, 0, 'no file bytes go through the server');
  } finally { s.server.close(); }
});

test('Sign in with Google: the refresh token signs in, the app\'s folder is found, the origin passed on', async function() {
  fresh();
  var s = await standIn();
  try {
    var res = await runAction(link, { connection: signedIn(s), name: 'interview.webm', contentType: 'video/webm', origin: 'http://localhost:55000' });
    assert.equal(res.status, 'success', res.error && res.error.message);
    assert.equal(res.output.folder, 'my-folder');
    assert.equal(res.output.bytes, null);
    var start = starts(s)[0];
    assert.equal(start.headers.origin, 'http://localhost:55000');
    assert.equal(start.headers['x-upload-content-length'], undefined, 'no size given, none asked of Google');
    assert.deepEqual(JSON.parse(start.body), { name: 'interview.webm', parents: ['my-folder'] });
  } finally { s.server.close(); }
});

test('no origin: none is sent (a server-to-server sender); slashes in the name become _', async function() {
  fresh();
  var s = await standIn();
  try {
    var res = await runAction(link, { connection: serviceAccount(s), name: 'a/b\\c.csv' });
    assert.equal(res.status, 'success', res.error && res.error.message);
    assert.equal(res.output.name, 'a_b_c.csv');
    assert.deepEqual(res.output.headers, { 'content-type': 'application/octet-stream' });
    assert.equal(starts(s)[0].headers.origin, undefined);
  } finally { s.server.close(); }
});

test('refusals, in words: not a Drive connection, no name, a bad origin, a bad size, Google refusing', async function() {
  fresh();
  var s = await standIn();
  try {
    var r1 = await runAction(link, { connection: { bucket: 'b' }, name: 'x' });
    assert.equal(r1.status, 'failed'); assert.match(r1.error.message, /not a Google Drive one/);
    var r2 = await runAction(link, { connection: serviceAccount(s), name: '   ' });
    assert.equal(r2.status, 'failed'); assert.match(r2.error.message, /needs a name/);
    var r3 = await runAction(link, { connection: serviceAccount(s), name: 'x', origin: 'javascript:alert(1)' });
    assert.equal(r3.status, 'failed'); assert.match(r3.error.message, /not a web address/);
    var r4 = await runAction(link, { connection: serviceAccount(s), name: 'x', bytes: -3 });
    assert.equal(r4.status, 'failed'); assert.match(r4.error.message, /whole number/);
    assert.equal(starts(s).length, 0, 'nothing was opened for a refused input');
    var r5 = await runAction(link, { connection: Object.assign(signedIn(s), { refreshToken: '' }), name: 'x' });
    assert.equal(r5.status, 'failed'); assert.match(r5.error.message, /not been signed in/);
  } finally { s.server.close(); }
  fresh();
  var g = await standIn({ startStatus: 403 });
  try {
    var r6 = await runAction(link, { connection: serviceAccount(g), name: 'x' });
    assert.equal(r6.status, 'failed'); assert.match(r6.error.message, /Google refused \(403/);
  } finally { g.server.close(); }
});

test('fileNamed: the newest file of that name in the folder, or null', async function() {
  fresh();
  var s = await standIn({ files: [{ id: 'file-9', name: 'O\'Neil.webm', size: '6000000', webViewLink: 'https://drive/file-9' }] });
  try {
    var f = await link.fileNamed(serviceAccount(s), 'O\'Neil.webm');
    assert.deepEqual(f, { id: 'file-9', name: 'O\'Neil.webm', bytes: 6000000, webViewLink: 'https://drive/file-9' });
    var ask = s.seen.filter(function(r) { return r.method === 'GET' && r.path === '/drive/v3/files'; }).pop();
    assert.equal(ask.query.get('q'), "name='O\\'Neil.webm' and '0AFolderId_12345' in parents and trashed=false");
    assert.equal(ask.query.get('supportsAllDrives'), 'true');
    assert.equal(ask.query.get('orderBy'), 'createdTime desc');
  } finally { s.server.close(); }
  fresh();
  var none = await standIn({ files: [] });
  try {
    assert.equal(await link.fileNamed(signedIn(none), 'missing.webm'), null);
    var q = none.seen.filter(function(r) { return r.method === 'GET' && r.path === '/drive/v3/files'; }).pop().query.get('q');
    assert.equal(q, "name='missing.webm' and 'my-folder' in parents and trashed=false");
  } finally { none.server.close(); }
});
