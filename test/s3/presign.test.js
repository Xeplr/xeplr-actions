// Signed S3 links against a stand-in that checks SigV4 itself
// (test/helpers/s3StandIn.js): what a browser can and cannot do with them.
var assert = require('node:assert');
var { test, before, after } = require('node:test');
var presign = require('../../lib/s3/presign');
var standIn = require('../helpers/s3StandIn');
var { runAction } = require('../../lib/runner');
var uploadLinkAction = require('../../lib/builtins/file/s3-upload-link');
var downloadLinkAction = require('../../lib/builtins/file/s3-download-link');

var MB = 1024 * 1024;
var s3;
var clock = { offset: 0 };

before(async function() {
  s3 = await standIn.start({ keys: { AKIATEST: 'secret', AKIAOTHER: 'other' }, bucket: 'acme-files', now: function() { return Date.now() + clock.offset; } });
});
after(function() { return s3.close(); });

function conn(extra) {
  return Object.assign({ bucket: 'acme-files', region: 'ap-south-1', accessKeyId: 'AKIATEST', secretAccessKey: 'secret', prefix: '/uploads/', endpoint: s3.url, forcePathStyle: true }, extra || {});
}
function put(link, body, headers) {
  return fetch(link.url, { method: 'PUT', headers: headers || link.headers, body: body });
}
async function code(promise) {
  try { await promise; } catch (err) { return err.code; }
  return 'no error';
}

test('a small file: one PUT link, signed for its type and exact size', async function() {
  var s = await presign.start(conn(), { name: 'prices.csv', bytes: 11, contentType: 'text/csv' });
  assert.equal(s.multipart, false);
  assert.equal(s.key, 'uploads/prices.csv');
  assert.equal(s.links.length, 1);
  assert.deepEqual(s.links[0].headers, { 'content-type': 'text/csv' });
  assert.match(s.links[0].url, /X-Amz-SignedHeaders=content-length%3Bcontent-type%3Bhost/);
  assert.doesNotMatch(s.links[0].url, /checksum/i, 'no checksum of an empty body in the link');

  assert.equal((await put(s.links[0], 'hello world, again')).status, 403, 'another size is refused');
  assert.equal((await put(s.links[0], 'hello world', { 'content-type': 'text/html' })).status, 403, 'another type is refused');
  var forged = Object.assign({}, s.links[0], { url: s.links[0].url.replace('prices.csv', 'other.csv') });
  assert.equal((await put(forged, 'hello world')).status, 403, 'another key is refused');
  assert.equal(s3.objects['uploads/prices.csv'], undefined);

  var res = await put(s.links[0], 'hello world');
  assert.equal(res.status, 200);
  assert.equal(String(s3.objects['uploads/prices.csv'].body), 'hello world');
  assert.equal(s3.objects['uploads/prices.csv'].type, 'text/csv');

  var done = await presign.finish(conn(), s.ticket, [], { check: true });
  assert.deepEqual([done.key, done.bytes, done.contentType], ['uploads/prices.csv', 11, 'text/csv']);
  assert.ok(done.etag);
});

test('a small file not sent: finish with check refuses; without, it trusts the caller', async function() {
  var s = await presign.start(conn(), { name: 'never.txt', bytes: 3 });
  assert.equal((await presign.finish(conn(), s.ticket, [])).key, 'uploads/never.txt');
  assert.equal(await code(presign.finish(conn(), s.ticket, [], { check: true })), 'NOT_UPLOADED');
  await put(s.links[0], 'abc');
  var wrong = await presign.start(conn(), { name: 'never.txt', bytes: 4 });
  assert.equal(await code(presign.finish(conn(), wrong.ticket, [], { check: true })), 'NOT_UPLOADED', 'another size in the bucket');
  assert.deepEqual((await presign.cancel(conn(), s.ticket)).cancelled, false, 'nothing to stop');
  var again = await presign.links(conn(), s.ticket, [7]);
  assert.equal(again.links.length, 1, 'a small file always has its one link');
});

test('a big file: parts signed for their sizes, completed from their ETags', async function() {
  var bytes = 11 * MB;
  var opts = { singleUpTo: 5 * MB, partSize: 5 * MB };
  var s = await presign.start(conn(), { name: 'export.parquet', folder: 'shop/2026-12', bytes: bytes }, opts);
  assert.equal(s.multipart, true);
  assert.equal(s.key, 'uploads/shop/2026-12/export.parquet');
  assert.deepEqual([s.parts, s.partSize], [3, 5 * MB]);
  assert.deepEqual(s.links.map(function(l) { return l.bytes; }), [5 * MB, 5 * MB, MB]);

  var file = Buffer.alloc(bytes);
  for (var i = 0; i < bytes; i++) file[i] = i % 251;
  assert.equal((await put(s.links[2], file.subarray(0, 2 * MB))).status, 403, 'a part of another size is refused');

  var parts = [];
  for (var n = 0; n < 3; n++) {
    var l = s.links[n];
    var r = await put(l, file.subarray((l.partNumber - 1) * 5 * MB, (l.partNumber - 1) * 5 * MB + l.bytes));
    assert.equal(r.status, 200);
    parts.push({ partNumber: l.partNumber, etag: r.headers.get('etag') });
  }
  assert.equal(await code(presign.finish(conn(), s.ticket, parts.slice(0, 2))), 'BAD_PARTS', 'every part');
  assert.equal(await code(presign.finish(conn(), s.ticket, [parts[0], parts[0], parts[2]])), 'BAD_PARTS', 'each once');
  assert.equal(await code(presign.finish(conn(), s.ticket, [parts[0], parts[1], { partNumber: 3 }])), 'BAD_PARTS', 'with its ETag');

  var done = await presign.finish(conn(), s.ticket, parts.reverse(), { check: true });
  assert.equal(done.etag, '"multi-3"');
  assert.ok(s3.objects['uploads/shop/2026-12/export.parquet'].body.equals(file));
  assert.equal(Object.keys(s3.uploads).length, 0);
});

test('fresh links for chosen parts; only this upload\'s parts', async function() {
  var s = await presign.start(conn(), { name: 'big.bin', bytes: 12 * MB }, { singleUpTo: 5 * MB, partSize: 5 * MB });
  var again = await presign.links(conn(), s.ticket, [3, 1], { linkSeconds: 60 });
  assert.deepEqual(again.links.map(function(l) { return [l.partNumber, l.bytes]; }), [[3, 2 * MB], [1, 5 * MB]]);
  assert.equal((await put(again.links[0], Buffer.alloc(2 * MB))).status, 200);
  assert.equal(await code(presign.links(conn(), s.ticket, [4])), 'BAD_PARTS');
  assert.equal(await code(presign.links(conn(), s.ticket, [1, 1])), 'BAD_PARTS');
  assert.equal(await code(presign.links(conn(), s.ticket, [])), 'BAD_PARTS');
  assert.equal(await code(presign.links(conn(), s.ticket, [1.5])), 'BAD_PARTS');
  var many = [];
  for (var i = 1; i <= 101; i++) many.push(i);
  assert.equal(await code(presign.links(conn(), s.ticket, many)), 'BAD_PARTS');
  assert.equal((await presign.cancel(conn(), s.ticket)).cancelled, true);
});

test('a ticket cannot be changed, moved to another connection, or used after it expires', async function() {
  var s = await presign.start(conn(), { name: 'a.bin', bytes: 12 * MB }, { singleUpTo: 5 * MB, partSize: 5 * MB, ticketSeconds: 60 });
  var body = JSON.parse(Buffer.from(s.ticket.split('.')[0], 'base64url'));
  body.k = 'uploads/someone-else.bin';
  var changed = Buffer.from(JSON.stringify(body)).toString('base64url') + '.' + s.ticket.split('.')[1];
  assert.equal(await code(presign.links(conn(), changed, [1])), 'BAD_TICKET');
  assert.equal(await code(presign.links(conn(), 'nonsense', [1])), 'BAD_TICKET');
  assert.equal(await code(presign.links(conn({ secretAccessKey: 'another' }), s.ticket, [1])), 'BAD_TICKET');
  assert.equal(await code(presign.links(conn({ bucket: 'other' }), s.ticket, [1])), 'BAD_TICKET');
  assert.equal((await presign.links(conn({ secretAccessKey: 'another', ticketSecret: 'x' }), s.ticket, [1], { ticketSecret: 'secret' })).links.length, 1, 'the host\'s own ticket secret');

  var later = { now: Date.now() + 61 * 1000 };
  assert.equal(await code(presign.links(conn(), s.ticket, [1], later)), 'TICKET_EXPIRED');
  assert.equal(await code(presign.finish(conn(), s.ticket, [], later)), 'TICKET_EXPIRED');
  assert.equal((await presign.cancel(conn(), s.ticket, later)).cancelled, true, 'an expired upload can still be stopped');
  assert.equal(Object.keys(s3.uploads).length, 0);
  assert.equal((await put(s.links[0], Buffer.alloc(5 * MB))).status, 404, 'its parts go nowhere after');
});

test('a link stops working when it expires', async function() {
  var s = await presign.start(conn(), { name: 'late.txt', bytes: 1 }, { linkSeconds: 60 });
  clock.offset = 61 * 1000;
  try {
    assert.equal((await put(s.links[0], 'x')).status, 403);
  } finally { clock.offset = 0; }
  assert.equal((await put(s.links[0], 'x')).status, 200);
});

test('keys stay inside the connection\'s folder; names are made safe', function() {
  var c = { bucket: 'b', prefix: 'uploads' };
  assert.equal(presign.keyFor(c, { name: '../../etc/passwd' }), 'uploads/.._.._etc_passwd');
  assert.equal(presign.keyFor(c, { name: 'a.csv', folder: '/x//y/' }), 'uploads/x/y/a.csv');
  assert.equal(presign.keyFor({ bucket: 'b' }, { name: 'a.csv' }), 'a.csv');
  assert.equal(presign.keyFor(c, { key: 'uploads/k/a.csv' }), 'uploads/k/a.csv');
  [[{ key: 'other/a.csv' }, 'KEY_OUTSIDE_PREFIX'], [{ key: 'uploadsX/a.csv' }, 'KEY_OUTSIDE_PREFIX'],
    [{ key: 'uploads/../a.csv' }, 'BAD_KEY'], [{ key: 'uploads//a.csv' }, 'BAD_KEY'], [{ key: '/uploads/a.csv' }, 'BAD_KEY'],
    [{ key: 'uploads/a\u0001.csv' }, 'BAD_KEY'], [{ key: 'uploads/' + 'x'.repeat(1100) }, 'BAD_KEY'],
    [{ name: '..' }, 'NO_NAME'], [{}, 'NO_NAME'], [{ name: 'a', folder: 'x/../y' }, 'BAD_KEY']
  ].forEach(function(c2) {
    assert.throws(function() { presign.keyFor(c, c2[0]); }, function(err) { return err.code === c2[1]; }, JSON.stringify(c2[0]));
  });
});

test('plan: one PUT up to 64 MB, then 16 MB parts grown to fit 10,000', function() {
  assert.deepEqual(presign.plan(0), { multipart: false, partSize: 0, parts: 1 });
  assert.deepEqual(presign.plan(64 * MB), { multipart: false, partSize: 64 * MB, parts: 1 });
  assert.deepEqual(presign.plan(64 * MB + 1), { multipart: true, partSize: 16 * MB, parts: 5 });
  var huge = presign.plan(presign.LIMITS.MAX_OBJECT);
  assert.ok(huge.parts <= 10000 && huge.partSize % MB === 0 && huge.partSize * huge.parts >= presign.LIMITS.MAX_OBJECT);
  ['x', -1, 1.5, null, presign.LIMITS.MAX_OBJECT + 1].forEach(function(b) {
    assert.throws(function() { presign.plan(b); }, function(err) { return err.code === 'BAD_SIZE'; }, String(b));
  });
  assert.throws(function() { presign.plan(100 * MB, { partSize: MB }); }, function(err) { return err.code === 'BAD_PART_SIZE'; });
});

test('start refuses before making anything: limits, expiry, type, connection, ticket secret', async function() {
  var before = Object.keys(s3.uploads).length;
  assert.equal(await code(presign.start(conn(), { name: 'a', bytes: 101 }, { maxBytes: 100 })), 'TOO_BIG');
  assert.equal(await code(presign.start(conn(), { name: 'a', bytes: 1 }, { linkSeconds: 604801 })), 'BAD_EXPIRY');
  assert.equal(await code(presign.start(conn(), { name: 'a', bytes: 1 }, { ticketSeconds: 0 })), 'BAD_EXPIRY');
  assert.equal(await code(presign.start(conn(), { name: 'a', bytes: 1, contentType: 'text/html\r\nx-evil: 1' })), 'BAD_CONTENT_TYPE');
  assert.equal(await code(presign.start(conn({ bucket: '' }), { name: 'a', bytes: 1 })), 'NO_BUCKET');
  assert.equal(await code(presign.start({ bucket: 'b' }, { name: 'a', bytes: 1 })), 'NO_REGION');
  assert.equal(await code(presign.start(conn({ secretAccessKey: '' }), { name: 'a', bytes: 70 * MB })), 'NO_TICKET_SECRET');
  assert.equal(await code(presign.links(conn(), 'a.b', [1])), 'BAD_TICKET');
  assert.equal(Object.keys(s3.uploads).length, before);
  var typed = await presign.start(conn(), { name: 'a.csv', bytes: 1, contentType: 'text/csv; charset=utf-8' });
  assert.equal(typed.contentType, 'text/csv; charset=utf-8');
});

test('a refused CreateMultipartUpload leaves nothing; a stopped one is not started', async function() {
  assert.equal(await code(presign.start(conn({ accessKeyId: 'AKIANOBODY' }), { name: 'a', bytes: 70 * MB })), undefined);
  var stop = new AbortController();
  stop.abort();
  var err = await presign.start(conn(), { name: 'a', bytes: 70 * MB }, { signal: stop.signal }).catch(function(e) { return e; });
  assert.ok(err instanceof Error);
  assert.equal(Object.keys(s3.uploads).length, 0);
});

test('s3-upload-link: a day by default, a fixed size when given', async function() {
  var res = await runAction(uploadLinkAction, { connection: conn(), name: 'from-supplier.csv', folder: 'acme', contentType: 'text/csv', bytes: 4 });
  assert.equal(res.status, 'success', res.error && res.error.message);
  assert.equal(res.output.key, 'uploads/acme/from-supplier.csv');
  assert.equal(res.output.method, 'PUT');
  assert.match(res.output.url, /X-Amz-Expires=86400/);
  assert.ok(Math.abs(new Date(res.output.expiresAt) - Date.now() - 86400 * 1000) < 5000);
  assert.equal((await put(res.output, 'abcde')).status, 403);
  assert.equal((await put(res.output, 'abcd')).status, 200);

  var any = await runAction(uploadLinkAction, { connection: conn(), key: 'uploads/any.bin', expiresIn: 600 });
  assert.equal(any.status, 'success', any.error && any.error.message);
  assert.doesNotMatch(any.output.url, /content-length/);
  assert.equal((await put(any.output, 'whatever size')).status, 200);

  var outside = await runAction(uploadLinkAction, { connection: conn(), key: 'secrets/x' });
  assert.equal(outside.status, 'failed');
  var tooLong = await runAction(uploadLinkAction, { connection: conn(), name: 'x', expiresIn: 8 * 86400 });
  assert.equal(tooLong.status, 'failed');
});

test('s3-download-link: reads the file, saved under the name given', async function() {
  s3.objects['uploads/report.xlsx'] = { body: Buffer.from('xlsx bytes'), type: 'application/vnd.ms-excel', etag: '"e"' };
  var res = await runAction(downloadLinkAction, { connection: conn(), key: 'uploads/report.xlsx', fileName: 'Sales — December.xlsx' });
  assert.equal(res.status, 'success', res.error && res.error.message);
  var got = await fetch(res.output.url);
  assert.equal(got.status, 200);
  assert.equal(await got.text(), 'xlsx bytes');
  assert.equal(got.headers.get('content-disposition'), 'attachment; filename="Sales _ December.xlsx"; filename*=UTF-8\'\'Sales%20%E2%80%94%20December.xlsx');
  var plain = await runAction(downloadLinkAction, { connection: conn(), name: 'report.xlsx' });
  assert.equal((await fetch(plain.output.url)).status, 200);
  var forged = plain.output.url.replace('report.xlsx', 'other.xlsx');
  assert.equal((await fetch(forged)).status, 403);
});

test('the stand-in refuses what S3 refuses (so the tests above mean something)', async function() {
  var link = await presign.uploadLink(conn(), { name: 'x.txt' });
  var u = new URL(link.url);
  u.searchParams.set('X-Amz-Expires', '999999');
  assert.equal((await fetch(u, { method: 'PUT', headers: link.headers, body: 'x' })).status, 403);
  var other = await presign.uploadLink(conn({ secretAccessKey: 'wrong' }), { name: 'x.txt' });
  assert.equal((await put(other, 'x')).status, 403);
});
