// A SMALL S3 ON THIS MACHINE THAT CHECKS SIGNED LINKS THE WAY S3 DOES —
// written from the SigV4 rules, not with the AWS SDK, so a test is not the
// SDK agreeing with itself. A presigned request is refused (403) when its
// signature, signed headers or expiry do not hold; a header-signed request
// (the SDK on the server: create/complete/abort/head) must name the access key.
//
// Holds objects and multipart uploads in memory: PUT object, POST ?uploads,
// PUT ?partNumber&uploadId, POST ?uploadId (parts' ETags checked, every part
// but the last ≥ 5 MB), DELETE ?uploadId, HEAD, GET.
var http = require('http');
var crypto = require('crypto');

function hex(buf) { return buf.toString('hex'); }
function sha(s) { return hex(crypto.createHash('sha256').update(s).digest()); }
function hmac(key, s) { return crypto.createHmac('sha256', key).update(s).digest(); }
function enc(s) { return encodeURIComponent(s).replace(/[!'()*]/g, function(c) { return '%' + c.charCodeAt(0).toString(16).toUpperCase(); }); }
function amzTime(s) { return Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8), +s.slice(9, 11), +s.slice(11, 13), +s.slice(13, 15)); }

/** null when the presigned request holds, else why not. */
function checkPresigned(req, u, keys, now) {
  var q = u.searchParams;
  if (q.get('X-Amz-Algorithm') !== 'AWS4-HMAC-SHA256') return 'algorithm';
  var cred = String(q.get('X-Amz-Credential') || '').split('/');
  var secret = keys[cred[0]];
  if (!secret) return 'unknown key';
  var date = q.get('X-Amz-Date') || '';
  var expires = Number(q.get('X-Amz-Expires'));
  if (!(expires >= 1 && expires <= 604800)) return 'expires';
  var at = amzTime(date);
  if (now() > at + expires * 1000) return 'expired';
  if (now() < at - 15 * 60 * 1000) return 'not yet valid';
  var signed = String(q.get('X-Amz-SignedHeaders') || '').split(';');
  if (signed.indexOf('host') < 0) return 'host not signed';
  var query = [];
  q.forEach(function(v, k) { if (k !== 'X-Amz-Signature') query.push([enc(k), enc(v)]); });
  query.sort(function(a, b) { return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : (a[1] < b[1] ? -1 : 1); });
  var headers = signed.map(function(h) {
    var v = req.headers[h];
    if (v === undefined) return null;
    return h + ':' + String(v).trim().replace(/\s+/g, ' ') + '\n';
  });
  if (headers.indexOf(null) >= 0) return 'a signed header is missing';
  var canonical = [req.method, u.pathname, query.map(function(p) { return p[0] + '=' + p[1]; }).join('&'),
    headers.join(''), signed.join(';'), q.get('X-Amz-Content-Sha256') || 'UNSIGNED-PAYLOAD'].join('\n');
  var scope = cred.slice(1).join('/');
  var toSign = ['AWS4-HMAC-SHA256', date, scope, sha(canonical)].join('\n');
  var k = hmac('AWS4' + secret, cred[1]);
  k = hmac(k, cred[2]); k = hmac(k, cred[3]); k = hmac(k, 'aws4_request');
  return hex(hmac(k, toSign)) === q.get('X-Amz-Signature') ? null : 'signature';
}

function etagOf(body) { return '"' + hex(crypto.createHash('md5').update(body).digest()) + '"'; }

/**
 * opts: { keys: { AKIA…: secret }, bucket, now?: () => ms }.
 * → { url, seen, objects, uploads, close }
 */
function start(opts) {
  var keys = opts.keys;
  var now = opts.now || Date.now;
  var seen = [];
  var objects = {};
  var uploads = {};
  var next = 1;
  var server = http.createServer(function(req, res) {
    var chunks = [];
    req.on('data', function(c) { chunks.push(c); });
    req.on('end', function() {
      var u = new URL(req.url, 'http://x');
      var body = Buffer.concat(chunks);
      var presigned = u.searchParams.has('X-Amz-Signature');
      var why = presigned ? checkPresigned(req, u, keys, now)
        : (keys[(/Credential=([^/]+)\//.exec(req.headers.authorization || '') || [])[1]] ? null : 'no access key');
      seen.push({ method: req.method, path: u.pathname, presigned: presigned, refused: why, bytes: body.length, headers: req.headers });
      function fail(status, code) { res.statusCode = status; res.setHeader('content-type', 'application/xml'); res.end('<?xml version="1.0"?><Error><Code>' + code + '</Code></Error>'); }
      if (why) return fail(403, why === 'expired' ? 'AccessDenied: Request has expired' : 'SignatureDoesNotMatch');
      var parts = u.pathname.split('/').slice(1);
      if (parts[0] !== opts.bucket) return fail(404, 'NoSuchBucket');
      var key = parts.slice(1).map(decodeURIComponent).join('/');
      var q = u.searchParams;
      res.setHeader('content-type', 'application/xml');

      if (req.method === 'POST' && q.has('uploads')) {
        var id = 'up-' + (next++);
        uploads[id] = { key: key, type: req.headers['content-type'], parts: {} };
        return res.end('<?xml version="1.0"?><InitiateMultipartUploadResult><Bucket>' + opts.bucket + '</Bucket><Key>' + key + '</Key><UploadId>' + id + '</UploadId></InitiateMultipartUploadResult>');
      }
      if (req.method === 'PUT' && q.has('uploadId')) {
        var up = uploads[q.get('uploadId')];
        if (!up || up.key !== key) return fail(404, 'NoSuchUpload');
        var tag = etagOf(body);
        up.parts[q.get('partNumber')] = { body: body, etag: tag };
        res.setHeader('ETag', tag);
        return res.end();
      }
      if (req.method === 'POST' && q.has('uploadId')) {
        var done = uploads[q.get('uploadId')];
        if (!done || done.key !== key) return fail(404, 'NoSuchUpload');
        var listed = [];
        String(body).replace(/<Part>([\s\S]*?)<\/Part>/g, function(_, p) {
          listed.push({ n: (/<PartNumber>(\d+)<\/PartNumber>/.exec(p) || [])[1], etag: ((/<ETag>([^<]*)<\/ETag>/.exec(p) || [])[1] || '').replace(/&quot;/g, '"') });
        });
        for (var i = 0; i < listed.length; i++) {
          var got = done.parts[listed[i].n];
          if (!got || got.etag !== listed[i].etag) return fail(400, 'InvalidPart');
          if (i < listed.length - 1 && got.body.length < 5 * 1024 * 1024) return fail(400, 'EntityTooSmall');
        }
        var whole = Buffer.concat(listed.map(function(p) { return done.parts[p.n].body; }));
        objects[key] = { body: whole, type: done.type, etag: '"multi-' + listed.length + '"' };
        delete uploads[q.get('uploadId')];
        return res.end('<?xml version="1.0"?><CompleteMultipartUploadResult><Bucket>' + opts.bucket + '</Bucket><Key>' + key + '</Key><ETag>&quot;multi-' + listed.length + '&quot;</ETag></CompleteMultipartUploadResult>');
      }
      if (req.method === 'DELETE' && q.has('uploadId')) {
        if (!uploads[q.get('uploadId')]) return fail(404, 'NoSuchUpload');
        delete uploads[q.get('uploadId')];
        res.statusCode = 204;
        return res.end();
      }
      if (req.method === 'PUT') {
        objects[key] = { body: body, type: req.headers['content-type'], etag: etagOf(body) };
        res.setHeader('ETag', objects[key].etag);
        return res.end();
      }
      if (req.method === 'HEAD' || req.method === 'GET') {
        var o = objects[key];
        if (!o) { res.statusCode = 404; return res.end(); }
        res.setHeader('content-type', o.type || 'application/octet-stream');
        res.setHeader('content-length', o.body.length);
        res.setHeader('ETag', o.etag);
        if (q.get('response-content-disposition')) res.setHeader('content-disposition', q.get('response-content-disposition'));
        return res.end(req.method === 'GET' ? o.body : undefined);
      }
      fail(405, 'MethodNotAllowed');
    });
  });
  return new Promise(function(resolve) {
    server.listen(0, '127.0.0.1', function() {
      resolve({
        url: 'http://127.0.0.1:' + server.address().port,
        seen: seen, objects: objects, uploads: uploads,
        close: function() { return new Promise(function(r) { server.close(r); }); }
      });
    });
  });
}

module.exports = { start: start, checkPresigned: checkPresigned };
