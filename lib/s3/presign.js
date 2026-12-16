// SIGNED S3 LINKS — a browser (or anyone given a link) sends a file straight
// to the bucket; the server signs, never carries the bytes.
//
//   start(conn, { name | key, folder?, bytes, contentType? }, opts)
//       → small file: one PUT link; big file: CreateMultipartUpload + the first
//         part links. Always a `ticket`: the upload's facts (bucket, key,
//         upload id, size, part size) signed with a key made from the
//         connection's secret, so the browser cannot point a later call at
//         another key, size or upload.
//   links(conn, ticket, [partNumbers], opts)   → fresh links (they last minutes)
//   finish(conn, ticket, [{ partNumber, etag }], opts) → CompleteMultipartUpload
//   cancel(conn, ticket, opts)                 → AbortMultipartUpload
//   uploadLink(conn, spec, opts)               → one PUT link, no ticket (a workflow emails it)
//   downloadLink(conn, { key, fileName? }, opts) → one GET link
//
// Every link signs Content-Length when the size is known, so S3 refuses a
// body of any other size: a 10 MB ticket cannot carry 5 GB. Keys stay inside
// the connection's prefix; a name is made safe (fileNames.safeName) and never
// climbs out with "..".
//
// Links: 15 minutes by default, 7 days at most (SigV4's ceiling).
// A ticket: 24 hours by default (a big upload on a slow line), 7 days at most.

var crypto = require('crypto');
var s3c = require('./client');
var fileNames = require('../fileNames');

var WHO = 's3 links';
var MB = 1024 * 1024;
var MIN_PART = 5 * MB;                    // S3's least part (all but the last)
var MAX_PART = 5 * 1024 * MB;             // S3's largest part, and largest single PUT
var MAX_PARTS = 10000;
var MAX_OBJECT = 5 * 1024 * 1024 * MB;    // 5 TiB
var PART_SIZE = 16 * MB;
var SINGLE_UP_TO = 64 * MB;               // files up to this go in one PUT
var LINK_SECONDS = 15 * 60;
var TICKET_SECONDS = 24 * 3600;
var MAX_SECONDS = 7 * 24 * 3600;
var LINKS_PER_CALL = 100;
var refuse = s3c.refuse;

function libs() {
  return { s3: s3c.peer('@aws-sdk/client-s3', WHO), presigner: s3c.peer('@aws-sdk/s3-request-presigner', WHO) };
}

function clientOf(lib, conn) { return new lib.s3.S3Client(s3c.clientConfig(conn)); }
function close(client) { if (client && client.destroy) client.destroy(); }
function nowMs(opts) { return opts && opts.now != null ? Number(opts.now) : Date.now(); }

/** A whole number of seconds between 1 and 7 days; `fallback` when not given. */
function secondsOf(value, fallback, what) {
  if (value == null || value === '') return fallback;
  var n = Number(value);
  if (!Number.isFinite(n) || n < 1 || Math.floor(n) !== n) throw refuse(WHO + ': ' + what + ' is a whole number of seconds.', 'BAD_EXPIRY');
  if (n > MAX_SECONDS) throw refuse(WHO + ': ' + what + ' is at most 7 days (604800 seconds); S3 refuses a longer link.', 'BAD_EXPIRY');
  return n;
}

/** A key's checks: no empty, "." or ".." part, no control character, 1024 bytes at most. */
function checkKey(key) {
  if (!key || Buffer.byteLength(key) > 1024) throw refuse(WHO + ': a key is 1 to 1024 bytes.', 'BAD_KEY');
  if (/[\u0000-\u001f\u007f\\]/.test(key)) throw refuse(WHO + ': a key may not hold control characters or "\\".', 'BAD_KEY');
  key.split('/').forEach(function(part) {
    if (part === '' || part === '.' || part === '..') throw refuse(WHO + ': "' + key + '" is not a plain path (an empty, "." or ".." part).', 'BAD_KEY');
  });
  return key;
}

/** A folder given by the host: each part made safe, empty parts dropped. */
function folderOf(folder) {
  if (folder == null || folder === '') return '';
  return String(folder).split('/').map(function(part) {
    if (part === '') return '';
    var safe = fileNames.safeName(part);
    if (!safe) throw refuse(WHO + ': "' + folder + '" is not a plain folder.', 'BAD_KEY');
    return safe;
  }).filter(Boolean).join('/');
}

/**
 * The object's key: `key` as given (inside the connection's prefix), else
 * <prefix>/<folder>/<safe name>.
 */
function keyFor(conn, spec) {
  var prefix = s3c.prefixOf(conn);
  spec = spec || {};
  if (spec.key != null && spec.key !== '') {
    var key = checkKey(String(spec.key));
    if (prefix && key.indexOf(prefix + '/') !== 0) throw refuse(WHO + ': "' + key + '" is outside the connection\'s folder "' + prefix + '".', 'KEY_OUTSIDE_PREFIX');
    return key;
  }
  var name = fileNames.safeName(spec.name);
  if (!name) throw refuse(WHO + ': give the file\'s name (or a key).', 'NO_NAME');
  return checkKey([prefix, folderOf(spec.folder), name].filter(Boolean).join('/'));
}

/** type/subtype (+ parameters), or application/octet-stream. */
function contentTypeOf(value) {
  if (value == null || value === '') return 'application/octet-stream';
  var t = String(value).trim();
  if (t.length > 200 || !/^[\w.+-]+\/[\w.+-]+(\s*;\s*[\w.+-]+=("[^"\r\n]*"|[\w.+-]+))*$/.test(t)) {
    throw refuse(WHO + ': "' + t + '" is not a content type (e.g. text/csv).', 'BAD_CONTENT_TYPE');
  }
  return t;
}

/** A size in bytes: a whole number from 0 to `max`. */
function bytesOf(value, max) {
  var n = Number(value);
  if (value == null || value === '' || !Number.isFinite(n) || n < 0 || Math.floor(n) !== n) throw refuse(WHO + ': give the file\'s size in bytes.', 'BAD_SIZE');
  if (n > max) throw refuse(WHO + ': ' + n + ' bytes is more than S3 takes this way (' + max + ').', 'BAD_SIZE');
  return n;
}

/**
 * How a file of `bytes` goes up: one PUT up to `singleUpTo` (64 MB), else
 * parts of `partSize` (16 MB), grown in whole MB when 10,000 parts would not
 * hold the file.
 */
function plan(bytes, opts) {
  opts = opts || {};
  var size = bytesOf(bytes, MAX_OBJECT);
  var singleUpTo = opts.singleUpTo == null ? SINGLE_UP_TO : Math.min(Number(opts.singleUpTo), MAX_PART);
  if (size <= singleUpTo) return { multipart: false, partSize: size, parts: 1 };
  var partSize = opts.partSize == null ? PART_SIZE : Number(opts.partSize);
  if (!(partSize >= MIN_PART && partSize <= MAX_PART)) throw refuse(WHO + ': a part is 5 MB to 5 GB.', 'BAD_PART_SIZE');
  var least = Math.ceil(size / MAX_PARTS);
  if (partSize < least) partSize = Math.ceil(least / MB) * MB;
  return { multipart: true, partSize: partSize, parts: Math.ceil(size / partSize) };
}

/** Bytes of part `n` (1-based) of an upload's ticket facts. */
function partBytes(t, n) { return n < t.c ? t.p : t.n - t.p * (t.c - 1); }

// -- tickets ----------------------------------------------------------------

function b64(buf) { return Buffer.from(buf).toString('base64url'); }

/** The key tickets are signed with: the host's own, else one made from the connection's secret. */
function ticketKey(conn, opts) {
  var secret = (opts && opts.ticketSecret) || conn.secretAccessKey;
  if (!secret) throw refuse(WHO + ': the connection has no secret to sign tickets with; pass ticketSecret.', 'NO_TICKET_SECRET');
  return crypto.createHmac('sha256', String(secret)).update('xeplr-s3-upload-ticket/1').digest();
}

function writeTicket(conn, facts, opts) {
  var body = b64(JSON.stringify(facts));
  return body + '.' + b64(crypto.createHmac('sha256', ticketKey(conn, opts)).update(body).digest());
}

/** The facts of a ticket this connection signed, unexpired (unless `allowExpired`). */
function readTicket(conn, ticket, opts) {
  var parts = typeof ticket === 'string' ? ticket.split('.') : [];
  if (parts.length !== 2 || ticket.length > 4096) throw refuse(WHO + ': that is not an upload ticket.', 'BAD_TICKET');
  var want = crypto.createHmac('sha256', ticketKey(conn, opts)).update(parts[0]).digest();
  var got = Buffer.from(parts[1], 'base64url');
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) throw refuse(WHO + ': that upload ticket was not signed for this connection.', 'BAD_TICKET');
  var facts = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  if (facts.b !== String(conn.bucket)) throw refuse(WHO + ': that upload ticket is for another bucket.', 'BAD_TICKET');
  if (!(opts && opts.allowExpired) && facts.e * 1000 <= nowMs(opts)) throw refuse(WHO + ': that upload ticket has expired; start the upload again.', 'TICKET_EXPIRED');
  return facts;
}

// -- links ------------------------------------------------------------------

/** A presigned link for `command`, with these headers signed (lower case). */
function sign(lib, client, command, seconds, headers, opts) {
  return lib.presigner.getSignedUrl(client, command, {
    expiresIn: seconds,
    signableHeaders: new Set(headers),
    signingDate: opts && opts.now != null ? new Date(nowMs(opts)) : undefined
  });
}

function putLink(lib, client, conn, put, seconds, opts) {
  var params = { Bucket: String(conn.bucket), Key: put.key, ContentType: put.contentType };
  var signed = ['content-type'];
  if (put.bytes != null) { params.ContentLength = put.bytes; signed.push('content-length'); }
  return sign(lib, client, new lib.s3.PutObjectCommand(params), seconds, signed, opts).then(function(url) {
    return { partNumber: 1, method: 'PUT', url: url, headers: { 'content-type': put.contentType }, bytes: put.bytes == null ? null : put.bytes };
  });
}

function linksOf(lib, client, conn, t, numbers, seconds, opts) {
  if (!t.u) return putLink(lib, client, conn, { key: t.k, contentType: t.t, bytes: t.n }, seconds, opts).then(function(one) { return [one]; });
  return Promise.all(numbers.map(function(n) {
    var bytes = partBytes(t, n);
    var cmd = new lib.s3.UploadPartCommand({ Bucket: String(conn.bucket), Key: t.k, UploadId: t.u, PartNumber: n, ContentLength: bytes });
    return sign(lib, client, cmd, seconds, ['content-length'], opts).then(function(url) {
      return { partNumber: n, method: 'PUT', url: url, headers: {}, bytes: bytes };
    });
  }));
}

/** Part numbers asked for: whole, 1..parts, each once, at most 100 a call. */
function numbersOf(t, numbers) {
  if (!Array.isArray(numbers) || !numbers.length) throw refuse(WHO + ': name the parts to link (1 to ' + t.c + ').', 'BAD_PARTS');
  if (numbers.length > LINKS_PER_CALL) throw refuse(WHO + ': at most ' + LINKS_PER_CALL + ' links a call.', 'BAD_PARTS');
  var seen = {};
  return numbers.map(function(v) {
    var n = Number(v);
    if (Math.floor(n) !== n || n < 1 || n > t.c || seen[n]) throw refuse(WHO + ': part ' + v + ' is not a part of this upload (1 to ' + t.c + ', each once).', 'BAD_PARTS');
    seen[n] = true;
    return n;
  });
}

function iso(seconds) { return new Date(seconds * 1000).toISOString(); }

/**
 * Begin an upload. spec: { name | key, folder?, bytes, contentType? }.
 * opts: { maxBytes?, linkSeconds?, ticketSeconds?, singleUpTo?, partSize?, ticketSecret?, signal?, now? }.
 */
async function start(conn, spec, opts) {
  opts = opts || {};
  spec = spec || {};
  s3c.checkConnection(conn, WHO);
  var key = keyFor(conn, spec);
  var contentType = contentTypeOf(spec.contentType);
  var how = plan(spec.bytes, opts);
  var bytes = Number(spec.bytes);
  if (opts.maxBytes != null && bytes > Number(opts.maxBytes)) throw refuse(WHO + ': this file is ' + bytes + ' bytes; at most ' + opts.maxBytes + ' may be sent.', 'TOO_BIG');
  var linkSeconds = secondsOf(opts.linkSeconds, LINK_SECONDS, 'linkSeconds');
  var ticketSeconds = secondsOf(opts.ticketSeconds, TICKET_SECONDS, 'ticketSeconds');
  ticketKey(conn, opts);   // refuse before anything is made in the bucket

  var lib = libs();
  var client = clientOf(lib, conn);
  try {
    var uploadId = null;
    if (how.multipart) {
      var made = await client.send(new lib.s3.CreateMultipartUploadCommand({ Bucket: String(conn.bucket), Key: key, ContentType: contentType }), { abortSignal: opts.signal });
      uploadId = made.UploadId;
      if (!uploadId) throw refuse(WHO + ': S3 gave no upload id.', 'S3_NO_UPLOAD_ID');
    }
    var t = { v: 1, b: String(conn.bucket), k: key, u: uploadId, n: bytes, p: how.partSize, c: how.parts, t: contentType, e: Math.floor(nowMs(opts) / 1000) + ticketSeconds };
    var first = [];
    for (var i = 1; i <= Math.min(how.parts, LINKS_PER_CALL); i++) first.push(i);
    var links = await linksOf(lib, client, conn, t, first, linkSeconds, opts);
    return {
      ticket: writeTicket(conn, t, opts),
      bucket: t.b, key: key, bytes: bytes, contentType: contentType,
      multipart: how.multipart, partSize: how.partSize, parts: how.parts,
      links: links,
      linksExpireAt: iso(Math.floor(nowMs(opts) / 1000) + linkSeconds),
      expiresAt: iso(t.e)
    };
  } catch (err) {
    if (uploadId) await client.send(new lib.s3.AbortMultipartUploadCommand({ Bucket: String(conn.bucket), Key: key, UploadId: uploadId })).catch(function() {});
    throw err;
  } finally {
    close(client);
  }
}

/** Fresh links for these parts of a ticket's upload. */
async function links(conn, ticket, numbers, opts) {
  opts = opts || {};
  s3c.checkConnection(conn, WHO);
  var t = readTicket(conn, ticket, opts);
  var linkSeconds = secondsOf(opts.linkSeconds, LINK_SECONDS, 'linkSeconds');
  var asked = numbersOf(t, t.u ? numbers : [1]);
  var lib = libs();
  var client = clientOf(lib, conn);
  try {
    return { links: await linksOf(lib, client, conn, t, asked, linkSeconds, opts), linksExpireAt: iso(Math.floor(nowMs(opts) / 1000) + linkSeconds) };
  } finally { close(client); }
}

/** Every part 1..n once, each with S3's ETag, sorted. */
function partsOf(t, parts) {
  if (!Array.isArray(parts) || parts.length !== t.c) throw refuse(WHO + ': give all ' + t.c + ' parts with their ETags.', 'BAD_PARTS');
  var seen = {};
  return parts.map(function(p) {
    var n = Number(p && p.partNumber);
    var etag = p && p.etag;
    if (Math.floor(n) !== n || n < 1 || n > t.c || seen[n]) throw refuse(WHO + ': part ' + (p && p.partNumber) + ' is not a part of this upload (1 to ' + t.c + ', each once).', 'BAD_PARTS');
    if (typeof etag !== 'string' || !etag || etag.length > 200) throw refuse(WHO + ': part ' + n + ' has no ETag (the bucket\'s CORS must expose ETag).', 'BAD_PARTS');
    seen[n] = true;
    return { PartNumber: n, ETag: etag };
  }).sort(function(a, b) { return a.PartNumber - b.PartNumber; });
}

/**
 * Finish an upload: a big one is completed from its parts; a small one has
 * nothing to complete. opts.check: HEAD the object and refuse when it is
 * missing or of another size (the key then needs s3:GetObject).
 */
async function finish(conn, ticket, parts, opts) {
  opts = opts || {};
  s3c.checkConnection(conn, WHO);
  var t = readTicket(conn, ticket, opts);
  var list = t.u ? partsOf(t, parts) : null;
  var lib = libs();
  var client = clientOf(lib, conn);
  try {
    var out = { bucket: t.b, key: t.k, bytes: t.n, contentType: t.t, etag: null, versionId: null };
    if (t.u) {
      var done = await client.send(new lib.s3.CompleteMultipartUploadCommand({ Bucket: t.b, Key: t.k, UploadId: t.u, MultipartUpload: { Parts: list } }), { abortSignal: opts.signal });
      out.etag = done.ETag || null;
      out.versionId = done.VersionId || null;
    }
    if (opts.check) {
      var head = await client.send(new lib.s3.HeadObjectCommand({ Bucket: t.b, Key: t.k }), { abortSignal: opts.signal }).catch(function(err) {
        var status = err && err.$metadata && err.$metadata.httpStatusCode;
        if (status === 404 || (err && err.name === 'NotFound')) throw refuse(WHO + ': "' + t.k + '" is not in the bucket; the file was not sent.', 'NOT_UPLOADED');
        throw err;
      });
      if (Number(head.ContentLength) !== t.n) throw refuse(WHO + ': "' + t.k + '" is ' + head.ContentLength + ' bytes, not ' + t.n + '.', 'NOT_UPLOADED');
      out.etag = head.ETag || out.etag;
      out.versionId = head.VersionId || out.versionId;
    }
    return out;
  } finally { close(client); }
}

/** Stop a big upload and drop its parts (allowed after the ticket expires). A small one has nothing to stop. */
async function cancel(conn, ticket, opts) {
  opts = opts || {};
  s3c.checkConnection(conn, WHO);
  var t = readTicket(conn, ticket, Object.assign({}, opts, { allowExpired: true }));
  if (!t.u) return { bucket: t.b, key: t.k, cancelled: false };
  var lib = libs();
  var client = clientOf(lib, conn);
  try {
    await client.send(new lib.s3.AbortMultipartUploadCommand({ Bucket: t.b, Key: t.k, UploadId: t.u }), { abortSignal: opts.signal });
    return { bucket: t.b, key: t.k, cancelled: true };
  } finally { close(client); }
}

/**
 * One PUT link, no ticket, for a workflow to hand on. spec: { name | key,
 * folder?, contentType?, bytes? } (bytes given = that exact size only).
 * opts: { expiresIn? (15 min), now? }.
 */
async function uploadLink(conn, spec, opts) {
  opts = opts || {};
  spec = spec || {};
  s3c.checkConnection(conn, WHO);
  var put = { key: keyFor(conn, spec), contentType: contentTypeOf(spec.contentType), bytes: spec.bytes == null || spec.bytes === '' ? null : bytesOf(spec.bytes, MAX_PART) };
  var seconds = secondsOf(opts.expiresIn, LINK_SECONDS, 'expiresIn');
  var lib = libs();
  var client = clientOf(lib, conn);
  try {
    var link = await putLink(lib, client, conn, put, seconds, opts);
    return { bucket: String(conn.bucket), key: put.key, method: 'PUT', url: link.url, headers: link.headers, bytes: put.bytes, expiresAt: iso(Math.floor(nowMs(opts) / 1000) + seconds) };
  } finally { close(client); }
}

/** A file name for Content-Disposition: plain ASCII in filename=, the real name in filename*. */
function dispositionOf(name) {
  var safe = fileNames.safeName(name);
  if (!safe) return undefined;
  var ascii = safe.replace(/[^\x20-\x7e]|["%;]/g, '_');
  return 'attachment; filename="' + ascii + '"; filename*=UTF-8\'\'' + encodeURIComponent(safe);
}

/** One GET link. spec: { key | name, folder?, fileName? }. opts: { expiresIn?, now? }. */
async function downloadLink(conn, spec, opts) {
  opts = opts || {};
  spec = spec || {};
  s3c.checkConnection(conn, WHO);
  var key = keyFor(conn, spec);
  var seconds = secondsOf(opts.expiresIn, LINK_SECONDS, 'expiresIn');
  var lib = libs();
  var client = clientOf(lib, conn);
  try {
    var params = { Bucket: String(conn.bucket), Key: key };
    var disposition = dispositionOf(spec.fileName);
    if (disposition) params.ResponseContentDisposition = disposition;
    var url = await sign(lib, client, new lib.s3.GetObjectCommand(params), seconds, [], opts);
    return { bucket: String(conn.bucket), key: key, method: 'GET', url: url, expiresAt: iso(Math.floor(nowMs(opts) / 1000) + seconds) };
  } finally { close(client); }
}

module.exports = {
  start: start, links: links, finish: finish, cancel: cancel,
  uploadLink: uploadLink, downloadLink: downloadLink,
  plan: plan, keyFor: keyFor,
  LIMITS: { MIN_PART: MIN_PART, MAX_PART: MAX_PART, MAX_PARTS: MAX_PARTS, MAX_OBJECT: MAX_OBJECT, PART_SIZE: PART_SIZE, SINGLE_UP_TO: SINGLE_UP_TO, LINK_SECONDS: LINK_SECONDS, TICKET_SECONDS: TICKET_SECONDS, MAX_SECONDS: MAX_SECONDS, LINKS_PER_CALL: LINKS_PER_CALL },
  _readTicket: readTicket
};
