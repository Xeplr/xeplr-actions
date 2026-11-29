// @flags: --require=./test/setup-data-dir.cjs
// A DuckDB file is opened only inside its root (the tenant's folder unless the
// caller names one), and once open DuckDB reads no other file: real files,
// two companies, the reads DuckDB itself offers (read_csv, read_text, glob,
// ATTACH, read_parquet, COPY TO).
var assert = require('node:assert');
var { test } = require('node:test');
var fs = require('fs');
var os = require('os');
var path = require('path');
var { registerMTs, runWithMt } = require('@xeplr/db');
var dataDir = require('../../lib/dataDir');
var duck = require('../../lib/drivers/db/duckdb');
var parquet = require('../../lib/formats/parquet');

registerMTs({ l1: { name: 'companyId', header: 'x-company-id' }, l2: { name: 'workspaceId', header: 'x-workspace-id' } });
var ACME = { mtId1: 'confine-acme', mtId2: 'ws1' };
var BETA = { mtId1: 'confine-beta', mtId2: 'ws1' };
function as(mt, fn) { return runWithMt(mt, fn); }
function lit(p) { return "'" + String(p).replace(/'/g, "''") + "'"; }

// A file outside every tenant's folder, the kind a server always has.
var OUTSIDE = fs.realpathSync(fs.mkdtempSync(path.join(fs.realpathSync(process.env.XEPLR_DATA_DIR), '..', 'confine-outside-')));
var SECRET = path.join(OUTSIDE, 'secret.csv');
fs.writeFileSync(SECRET, 'k,v\nkey,s3cr3t\n');

async function makeDb(file, sql) {
  var pool = await duck.connect({ file: file, access: 'rw', trusted: true });
  try { await duck.query(pool, sql); } finally { await duck.close(pool); }
}

async function folders() {
  var acme = await as(ACME, function() { return dataDir.tenantFolder(); });
  var beta = await as(BETA, function() { return dataDir.tenantFolder(); });
  var betaFile = path.join(beta, 'warehouses', 'w1', 'replica.duckdb');
  fs.mkdirSync(path.dirname(betaFile), { recursive: true });
  await as(BETA, function() { return makeDb(betaFile, "CREATE OR REPLACE TABLE orders AS SELECT 'beta-only' AS who"); });
  var acmeFile = path.join(acme, 'warehouses', 'w1', 'replica.duckdb');
  fs.mkdirSync(path.dirname(acmeFile), { recursive: true });
  await as(ACME, function() { return makeDb(acmeFile, "CREATE OR REPLACE TABLE orders AS SELECT 'acme' AS who"); });
  return { acme: acme, beta: beta, acmeFile: acmeFile, betaFile: betaFile };
}

test('another company\'s file is refused: by full path, by ../, through a link, read or write', async function() {
  var f = await folders();
  for (var access of ['ro', 'rw']) {
    await assert.rejects(as(ACME, function() { return duck.connect({ file: f.betaFile, access: access }); }),
      function(err) { return err.code === 'DUCKDB_PATH_REFUSED' && /outside this company's folder/.test(err.message); });
  }
  var climb = path.join(f.acme, '..', '..', 'confine-beta', 'ws1', 'warehouses', 'w1', 'replica.duckdb');
  await assert.rejects(as(ACME, function() { return duck.connect({ file: climb }); }), { code: 'DUCKDB_PATH_REFUSED' });
  // database / path spellings are judged the same as file.
  await assert.rejects(as(ACME, function() { return duck.connect({ database: f.betaFile }); }), { code: 'DUCKDB_PATH_REFUSED' });
  await assert.rejects(as(ACME, function() { return duck.connect({ path: f.betaFile }); }), { code: 'DUCKDB_PATH_REFUSED' });
  // A link inside ACME's folder that points at BETA's file.
  var link = path.join(f.acme, 'looks-like-mine.duckdb');
  fs.rmSync(link, { force: true });
  fs.symlinkSync(f.betaFile, link);
  await assert.rejects(as(ACME, function() { return duck.connect({ file: link }); }), { code: 'DUCKDB_PATH_REFUSED' });
  // A folder link: a file "inside" it is really elsewhere.
  var dirLink = path.join(f.acme, 'linked-dir');
  fs.rmSync(dirLink, { force: true });
  fs.symlinkSync(path.dirname(f.betaFile), dirLink);
  await assert.rejects(as(ACME, function() { return duck.connect({ file: path.join(dirLink, 'replica.duckdb') }); }), { code: 'DUCKDB_PATH_REFUSED' });
  // And with no tenant at all there is no folder, so nothing opens.
  await assert.rejects(duck.connect({ file: f.acmeFile }), { code: 'NO_TENANT' });
  // Its own file opens, and reads.
  var own = await as(ACME, function() { return duck.connect({ file: f.acmeFile }); });
  try { assert.deepEqual((await duck.query(own, 'SELECT who FROM orders')).rows, [{ who: 'acme' }]); } finally { await duck.close(own); }
});

test('a caller\'s root confines the same way, and must be a real absolute folder', async function() {
  var f = await folders();
  await assert.rejects(duck.connect({ file: f.betaFile, root: path.join(f.acme, 'warehouses') }), { code: 'DUCKDB_PATH_REFUSED' });
  await assert.rejects(duck.connect({ file: f.acmeFile, root: 'relative/dir' }), /root must be an absolute folder/);
  await assert.rejects(duck.connect({ file: 's3://bucket/x.duckdb', root: f.acme }), /is an address/);
  var pool = await duck.connect({ file: f.acmeFile, root: path.join(f.acme, 'warehouses') });
  await duck.close(pool);
});

test('safe (the default): DuckDB reads no other file — read_csv, read_text, glob, ATTACH, read_parquet, COPY all refused', async function() {
  var f = await folders();
  var parquetFile = path.join(f.acme, 'own.parquet');
  await as(ACME, async function() {
    var w = await duck.connect({ file: ':memory:', access: 'rw', trusted: true });
    try { await duck.query(w, 'COPY (SELECT 1 AS x) TO ' + lit(parquetFile) + ' (FORMAT parquet)'); } finally { await duck.close(w); }
  });
  var pool = await as(ACME, function() { return duck.connect({ file: f.acmeFile }); });
  try {
    var tries = [
      'SELECT * FROM read_csv(' + lit('/etc/hosts') + ')',
      'SELECT * FROM read_csv(' + lit(SECRET) + ')',
      'SELECT * FROM read_text(' + lit(SECRET) + ')',
      'SELECT * FROM glob(' + lit('/**/*.duckdb') + ')',
      'SELECT * FROM glob(' + lit(path.join(f.acme, '*')) + ')',
      'SELECT * FROM read_parquet(' + lit(parquetFile) + ')',
      'COPY (SELECT 1) TO ' + lit(path.join(f.acme, 'out.csv')),
      'INSTALL httpfs',
      'LOAD httpfs'
    ];
    for (var i = 0; i < tries.length; i++) {
      await assert.rejects(duck.query(pool, tries[i]), /Permission Error|disabled/, tries[i]);
    }
    // ATTACH of another company's file, and of one's own: neither.
    await assert.rejects(duck.query(pool, 'ATTACH ' + lit(f.betaFile) + ' AS b (READ_ONLY)'), /Permission Error/);
    await assert.rejects(duck.query(pool, 'ATTACH ' + lit(f.acmeFile + '.x') + ' AS b'), /Permission Error/);
    // And it cannot be switched back on.
    await assert.rejects(duck.query(pool, 'SET enable_external_access = true'), /Cannot enable external access|locked/);
    await assert.rejects(duck.query(pool, "SET allowed_directories = ['/']"), /locked/);
    await assert.rejects(duck.query(pool, 'RESET lock_configuration'), /locked|Cannot/);
    // The file's own tables still read.
    assert.deepEqual((await duck.query(pool, 'SELECT who FROM orders')).rows, [{ who: 'acme' }]);
  } finally { await duck.close(pool); }
  // A safe :memory: is the same: nothing outside it.
  var mem = await duck.connect({ file: ':memory:', access: 'rw' });
  try { await assert.rejects(duck.query(mem, 'SELECT * FROM read_csv(' + lit(SECRET) + ')'), /Permission Error/); } finally { await duck.close(mem); }
});

test('trusted: files inside its root read and write (ATTACH, read_parquet, COPY); outside is refused', async function() {
  var f = await folders();
  var replica2 = path.join(path.dirname(f.acmeFile), 'cube_x_v1.duckdb');
  fs.rmSync(replica2, { force: true });
  await as(ACME, async function() {
    var pool = await duck.connect({ file: replica2, access: 'rw', trusted: true });
    try {
      // What a cube build does: attach its replica read-only, roll it up.
      await duck.query(pool, 'ATTACH ' + lit(f.acmeFile) + ' AS src (READ_ONLY)');
      await duck.query(pool, 'CREATE TABLE cube AS SELECT who, count(*) AS n FROM src.orders GROUP BY who');
      await duck.query(pool, 'DETACH src');
      var out = path.join(f.acme, 'exports', 'cube.parquet');
      fs.mkdirSync(path.dirname(out), { recursive: true });
      await duck.query(pool, 'COPY cube TO ' + lit(out) + ' (FORMAT parquet)');
      assert.deepEqual((await duck.query(pool, 'SELECT who FROM read_parquet(' + lit(out) + ')')).rows, [{ who: 'acme' }]);
      await assert.rejects(duck.query(pool, 'ATTACH ' + lit(f.betaFile) + ' AS b (READ_ONLY)'), /Permission Error/);
      await assert.rejects(duck.query(pool, 'SELECT * FROM read_csv(' + lit(SECRET) + ')'), /Permission Error/);
      await assert.rejects(duck.query(pool, 'SELECT * FROM read_csv(' + lit(path.join(f.acme, '..', '..', 'confine-beta', 'ws1', 'x.csv')) + ')'), /Permission Error/);
      await assert.rejects(duck.query(pool, 'SET enable_external_access = true'), /Cannot enable external access|locked/);
    } finally { await duck.close(pool); }
  });
});

test('a read while the same file is open to write, in one process, is served by the writer', async function() {
  var f = await folders();
  await as(ACME, async function() {
    var writer = await duck.connect({ file: f.acmeFile, access: 'rw', trusted: true });
    try {
      var reader = await duck.connect({ file: f.acmeFile });
      try {
        assert.equal(reader.__duck, writer.__duck);
        assert.deepEqual((await duck.query(reader, 'SELECT who FROM orders')).rows, [{ who: 'acme' }]);
      } finally { await duck.close(reader); }
      // A second writer in the other mode is refused rather than opened twice.
      await assert.rejects(duck.connect({ file: f.acmeFile, access: 'rw' }), /already open read-write in another mode/);
    } finally { await duck.close(writer); }
  });
});

test('Parquet read and write (formats) still work inside the tenant folder', async function() {
  await as(ACME, async function() {
    var dir = path.join(dataDir.tenantFolder(), 'parts-' + process.pid + '-' + Date.now());
    async function* rows() { yield { a: 1 }; yield { a: 2 }; }
    await parquet.writeAll(rows(), { dir: dir, columns: [{ name: 'a', type: 'number' }] });
    var back = [];
    for await (var r of parquet.readRows(dir)) back.push(r);
    assert.deepEqual(back, [{ a: 1 }, { a: 2 }]);
    // A query on a DuckDB file of this company, written straight to Parquet.
    var f = await folders();
    var out = path.join(dataDir.tenantFolder(), 'q2p-' + process.pid + '-' + Date.now());
    var res = await parquet.writeQuery({ dbType: 'duckdb', connection: { file: f.acmeFile }, sql: 'SELECT who FROM orders', dir: out });
    assert.equal(res.rows, 1);
  });
});

test('cleanup', function() {
  fs.rmSync(OUTSIDE, { recursive: true, force: true });
  assert.ok(os.tmpdir());
});
