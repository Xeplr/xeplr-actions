// @flags: --test-concurrency=1
// Files on a REAL SFTP server: its key checked, files listed, read (stream and
// a local copy for Excel), written, moved, deleted — and moved into a table
// by the move action, each file once.
//
//   SFTP_TEST_HOST, SFTP_TEST_PORT, SFTP_TEST_USER, SFTP_TEST_PASSWORD,
//   SFTP_TEST_HOST_KEY (SHA256:… — `ssh-keyscan -p <port> <host> | ssh-keygen -lf -`),
//   SFTP_TEST_DIR (a folder the user may write; default upload)
//
// Locally: docker run -d --name xeplr-test-sftp -p 127.0.0.1:2223:22 atmoz/sftp "tester:<password>:1001:100:upload"
// Without the settings every test here is skipped, saying which settings run it.
// @live-only lib/drivers/file/sftp.js when SFTP_TEST_HOST,SFTP_TEST_USER,SFTP_TEST_PASSWORD,SFTP_TEST_HOST_KEY
var nodeTest = require('node:test');
var assert = require('node:assert');
var fs = require('fs');
var fsp = require('fs/promises');
var path = require('path');

var actions = require('../../index');
var sftp = require('../../lib/drivers/file/sftp');
var fileUpload = require('../../lib/builtins/file/upload');
var move = require('../../lib/builtins/move');
var duck = require('../../lib/drivers/db/duckdb');
var dataDir = require('../../lib/dataDir');

var e = process.env;
var unset = ['SFTP_TEST_HOST', 'SFTP_TEST_USER', 'SFTP_TEST_PASSWORD', 'SFTP_TEST_HOST_KEY'].filter(function(n) { return !e[n]; });
var SKIP = unset.length ? 'needs ' + unset.join(', ') : false;

function conn(extra) {
  return Object.assign({ host: e.SFTP_TEST_HOST, port: Number(e.SFTP_TEST_PORT || 22), username: e.SFTP_TEST_USER,
    password: e.SFTP_TEST_PASSWORD, hostKey: e.SFTP_TEST_HOST_KEY }, extra || {});
}

// Each test in its own remote folder, removed after.
var DIR = (e.SFTP_TEST_DIR || 'upload') + '/xa_' + Date.now().toString(36);
function at(name) { return DIR + '/' + name; }

nodeTest.after(async function() {
  if (SKIP) return;
  var Client = require('ssh2-sftp-client');
  var c = new Client();
  await c.connect({ host: e.SFTP_TEST_HOST, port: Number(e.SFTP_TEST_PORT || 22), username: e.SFTP_TEST_USER, password: e.SFTP_TEST_PASSWORD,
    hostVerifier: function(key) { return sftp._fingerprint(key) === e.SFTP_TEST_HOST_KEY; } });
  await c.rmdir(DIR, true).catch(function() {});
  await c.end();
});

nodeTest('the server\'s key: none given is refused, naming the key it showed; a wrong one is refused; the right one connects',
  { skip: SKIP }, async function() {
    await assert.rejects(sftp.listFiles(conn({ hostKey: '', path: '.' })), function(err) {
      return err.code === 'SFTP_HOST_KEY' && err.hostKey === e.SFTP_TEST_HOST_KEY && /confirm/.test(err.message);
    });
    await assert.rejects(sftp.listFiles(conn({ hostKey: 'SHA256:' + 'A'.repeat(43), path: '.' })), function(err) {
      return err.code === 'SFTP_HOST_KEY' && /not the one this connection trusts/.test(err.message);
    });
    await assert.rejects(sftp.listFiles(conn({ password: 'wrong', path: '.' })), { code: 'SFTP_CONNECT_FAILED' });
    await assert.rejects(sftp.listFiles(conn({ host: '', path: '.' })), { code: 'SFTP_HOST_REQUIRED' });
    // Several trusted keys, the key without its SHA256: prefix: still the right one.
    var listed = await sftp.listFiles(conn({ hostKey: 'SHA256:' + 'B'.repeat(43) + ', ' + e.SFTP_TEST_HOST_KEY.replace(/^SHA256:/, ''), path: '.' }));
    assert.ok(Array.isArray(listed));
  });

nodeTest('write, list, read as a stream, move, delete', { skip: SKIP }, async function() {
  var Client = require('ssh2-sftp-client');
  var c = new Client();
  await c.connect({ host: e.SFTP_TEST_HOST, port: Number(e.SFTP_TEST_PORT || 22), username: e.SFTP_TEST_USER, password: e.SFTP_TEST_PASSWORD,
    hostVerifier: function(key) { return sftp._fingerprint(key) === e.SFTP_TEST_HOST_KEY; } });
  await c.mkdir(DIR, true);
  await c.end();

  var w = await sftp.writeFile(conn({ path: at('a.csv') }), { content: 'sku,qty\nA1,1\nA2,2\n' });
  assert.strictEqual(w.bytes, 18);
  var local = path.join(dataDir.tenantFolder(), 'sftp-up-' + Date.now() + '.csv');
  await fsp.writeFile(local, 'sku,qty\nB1,9\n');
  assert.strictEqual((await sftp.writeFile(conn({ path: at('b.csv') }), { filePath: local })).bytes, 13);
  await assert.rejects(sftp.writeFile(conn({ path: at('x.csv') }), {}), /content or opts.filePath/);

  var files = await sftp.listFiles(conn({ path: DIR }));
  assert.deepStrictEqual(files.map(function(f) { return [f.name, f.size]; }).sort(), [['a.csv', 18], ['b.csv', 13]]);
  assert.ok(files.every(function(f) { return f.path === at(f.name) && !isNaN(Date.parse(f.mtime)); }));

  var stream = await sftp.openStream(conn({ path: at('a.csv') }));
  var text = '';
  for await (var chunk of stream) text += chunk;
  assert.strictEqual(text, 'sku,qty\nA1,1\nA2,2\n');

  await sftp.moveFile(conn(), { from: at('b.csv'), to: at('b2.csv') });
  await sftp.deleteFile(conn({ path: at('b2.csv') }));
  assert.deepStrictEqual((await sftp.listFiles(conn({ path: DIR }))).map(function(f) { return f.name; }), ['a.csv']);
  await sftp.deleteFile(conn({ path: at('a.csv') }));
});

nodeTest('Excel over SFTP: read from a local copy, deleted once its rows are read', { skip: SKIP }, async function() {
  var writer = require('../../lib/formats/writers').getWriter('xlsx');
  var xlsx = path.join(dataDir.tenantFolder(), 'sftp-' + Date.now() + '.xlsx');
  var w = writer.open(xlsx, { columns: [{ header: 'sku' }, { header: 'qty', kind: 'number' }] });
  await w.writeRow({ values: ['X1', 7] });
  await w.writeRow({ values: ['X2', 8] });
  await w.close();
  await sftp.writeFile(conn({ path: at('book.xlsx') }), { filePath: xlsx });

  var scratchBefore = fs.readdirSync(dataDir.scratch()).filter(function(n) { return /^sftp-/.test(n); });
  var rows = [];
  for await (var row of await fileUpload.read({ sourceType: 'sftp', sourcePath: at('book.xlsx'), format: 'excel', connection: conn() })) rows.push(row);
  assert.deepStrictEqual(rows.map(function(r) { return [r.sku, Number(r.qty)]; }), [['X1', 7], ['X2', 8]]);
  var scratchAfter = fs.readdirSync(dataDir.scratch()).filter(function(n) { return /^sftp-/.test(n); });
  assert.deepStrictEqual(scratchAfter, scratchBefore, 'the local copy is gone');
  await sftp.deleteFile(conn({ path: at('book.xlsx') }));
});

nodeTest('move: an SFTP folder into a table, each file once, a changed file replacing its rows', { skip: SKIP }, async function() {
  await sftp.writeFile(conn({ path: at('sales_1.csv') }), { content: 'sku,qty\nS1,1\n' });
  await sftp.writeFile(conn({ path: at('sales_2.csv') }), { content: 'sku,qty\nS2,2\n' });
  await sftp.writeFile(conn({ path: at('other.csv') }), { content: 'sku,qty\nZ,0\n' });
  var target = path.join(await fsp.mkdtemp(path.join(dataDir.tenantFolder(), 'sftp-move-')), 't.duckdb');
  async function run(input) {
    actions.clear();
    actions.register(move);
    var r = await actions.runAction({ name: 'move', input: Object.assign({
      sourceKind: 'files', sourceConnection: conn(),
      source: { sourceType: 'sftp', folder: DIR, pattern: 'sales_*.csv', format: 'csv' },
      targetDbType: 'duckdb', targetConnection: { file: target, access: 'rw' }, targetTable: 'sales' }, input || {}) });
    assert.strictEqual(r.status, 'success', r.error && r.error.message);
    return r.output;
  }
  async function rows() {
    var ro = await duck.connect({ file: target, access: 'ro' });
    try {
      return (await duck.query(ro, 'SELECT source_file, sku, qty FROM sales ORDER BY sku', [])).rows
        .map(function(x) { return x.source_file + ':' + x.sku + '=' + Number(x.qty); });
    } finally { await duck.close(ro); }
  }
  assert.deepStrictEqual((await run()).files, [at('sales_1.csv'), at('sales_2.csv')]);
  assert.strictEqual((await run()).completed, 0, 'nothing new');
  await sftp.writeFile(conn({ path: at('sales_2.csv') }), { content: 'sku,qty\nS2,20\nS3,30\n' });
  assert.deepStrictEqual((await run()).files, [at('sales_2.csv')]);
  assert.deepStrictEqual(await rows(), [at('sales_1.csv') + ':S1=1', at('sales_2.csv') + ':S2=20', at('sales_2.csv') + ':S3=30']);

  var s = await actions.sources.sample('files', { sourceType: 'sftp', folder: DIR, pattern: 'sales_*.csv', format: 'csv', connection: conn() }, {}, 2);
  assert.deepStrictEqual(s.columns, ['sku', 'qty', 'source_file']);
  assert.strictEqual(s.rows.length, 2);

  actions.clear();
  actions.register(move);
  var noConn = await actions.runAction({ name: 'move', input: { sourceKind: 'files', source: { sourceType: 'sftp', folder: DIR, format: 'csv' },
    targetDbType: 'duckdb', targetConnection: { file: target, access: 'rw' }, targetTable: 'sales' } });
  assert.strictEqual(noConn.error.code, 'CONNECTION_REQUIRED');
});
