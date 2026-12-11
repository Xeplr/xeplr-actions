// @flags: --test-concurrency=1
// The move action: any kind of source, one write half — into real Postgres and
// a real DuckDB file. The services' own reads run live in connectors.live.test.js.
var db = require('../helpers/databases');
var test = db.testWith('pg');
var assert = require('node:assert');
var fsp = require('fs/promises');
var path = require('path');
var pg = require('pg');

var actions = require('../../index');
var driver = require('../../lib/drivers/db/postgres');
var duck = require('../../lib/drivers/db/duckdb');
var dataDir = require('../../lib/dataDir');
var move = require('../../lib/builtins/move');
var dbMove = require('../../lib/builtins/db/move');
var sources = require('../../lib/move/readers');

var CONN = db.config('pg', 'xeplr_actions_test');
var pool = null;
var made = [];

function tempTable(p) {
  var t = (p || 'mv') + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
  made.push(t);
  return t;
}

async function writeFile(name, text) {
  var dir = await fsp.mkdtemp(path.join(dataDir.tenantFolder(), 'move-'));
  var file = path.join(dir, name);
  await fsp.writeFile(file, text);
  return file;
}

async function run(input, system) {
  actions.clear();
  actions.register(move);
  var lines = [];
  var result = await actions.runAction({
    name: 'move',
    input: Object.assign({ targetDbType: 'postgres', targetConnection: CONN }, input),
    system: Object.assign({ log: function(text) { lines.push(text); } }, system || {})
  });
  return { result: result, lines: lines };
}

async function rowsOf(table, order) {
  return (await pool.query('SELECT * FROM ' + driver.quoteIdent(table) + (order ? ' ORDER BY ' + order : ''))).rows;
}

var CSV = ['sku,name,price,note', 'A1,Widget,10.5,x', 'A2,Gadget,22,y', 'A3,Doohickey,7.25,z'].join('\n');

test.before(async function() {
  var admin = new pg.Pool(Object.assign({}, CONN, { database: 'postgres', connectionTimeoutMillis: 3000 }));
  var res = await admin.query("SELECT 1 FROM pg_database WHERE datname='xeplr_actions_test'");
  if (res.rows.length === 0) await admin.query('CREATE DATABASE xeplr_actions_test');
  await admin.end();
  pool = await driver.connect(CONN);
});

test.after(async function() {
  if (!pool) return;
  for (var t of made) {
    await pool.query('DROP TABLE IF EXISTS ' + driver.quoteIdent(t)).catch(function() {});
    await pool.query('DROP TABLE IF EXISTS ' + driver.quoteIdent(t + '_import_errors')).catch(function() {});
  }
  await driver.close(pool);
});

test('files → Postgres: columns renamed, an unlisted one left out, every row in, the movement on each row', async function() {
  var file = await writeFile('items.csv', CSV);
  var table = tempTable('mv_files');
  var r = await run({
    sourceKind: 'files', source: { sourceType: 'local', sourcePath: file, format: 'csv' },
    columns: [{ from: 'sku', to: 'code' }, { from: 'name' }, { from: 'price', to: 'unit_price' }],
    targetTable: table, movementId: 'mv_test_files'
  });
  assert.strictEqual(r.result.status, 'success', r.result.error && r.result.error.message);
  var rows = await rowsOf(table, 'code');
  assert.deepStrictEqual(rows.map(function(x) { return [x.code, x.name, Number(x.unit_price)]; }),
    [['A1', 'Widget', 10.5], ['A2', 'Gadget', 22], ['A3', 'Doohickey', 7.25]]);
  assert.ok(!('note' in rows[0]), 'a column not in the mapping is left out');
  assert.ok(rows.every(function(x) { return x.__xeplr_movement_id__ === 'mv_test_files'; }));
  assert.strictEqual(r.result.output.sourceKind, 'files');
  assert.strictEqual(r.result.output.completed, 3);
  assert.ok(r.lines.indexOf('Source: Files') !== -1, r.lines.join('\n'));
  assert.ok(r.lines.some(function(l) { return /^Done — 3 loaded/.test(l); }), r.lines.join('\n'));
});

test('files: Append adds, Replace empties first, Upsert updates by its key', async function() {
  var table = tempTable('mv_modes');
  var first = await writeFile('a.csv', CSV);
  var src = { sourceType: 'local', sourcePath: first, format: 'csv' };
  assert.strictEqual((await run({ sourceKind: 'files', source: src, targetTable: table })).result.status, 'success');
  assert.strictEqual((await run({ sourceKind: 'files', source: src, targetTable: table, writeMode: 'append' })).result.status, 'success');
  assert.strictEqual((await rowsOf(table)).length, 6);

  var rep = await run({ sourceKind: 'files', source: src, targetTable: table, writeMode: 'replace' });
  assert.strictEqual(rep.result.status, 'success', rep.result.error && rep.result.error.message);
  assert.strictEqual(rep.result.output.truncated, true);
  assert.strictEqual((await rowsOf(table)).length, 3);

  var changed = await writeFile('b.csv', ['sku,name,price,note', 'A2,Gadget,99,y', 'A4,Thing,1,w'].join('\n'));
  var up = await run({ sourceKind: 'files', source: { sourceType: 'local', sourcePath: changed, format: 'csv' },
    targetTable: table, writeMode: 'upsert', primaryKeys: ['sku'] });
  assert.strictEqual(up.result.status, 'success', up.result.error && up.result.error.message);
  var rows = await rowsOf(table, 'sku');
  assert.deepStrictEqual(rows.map(function(x) { return [x.sku, Number(x.price)]; }), [['A1', 10.5], ['A2', 99], ['A3', 7.25], ['A4', 1]]);
});

test('files → a DuckDB file: the same path writes any target', async function() {
  var file = await writeFile('items.csv', CSV);
  var target = path.join(path.dirname(file), 'w.duckdb');
  var r = await run({ sourceKind: 'files', source: { sourceType: 'local', sourcePath: file, format: 'csv' },
    targetDbType: 'duckdb', targetConnection: { file: target, access: 'rw' }, targetTable: 'items', writeMode: 'replace' });
  assert.strictEqual(r.result.status, 'success', r.result.error && r.result.error.message);
  var ro = await duck.connect({ file: target, access: 'ro' });
  try {
    var got = await duck.query(ro, 'SELECT sku FROM items ORDER BY sku', []);
    assert.deepStrictEqual(got.rows.map(function(x) { return x.sku; }), ['A1', 'A2', 'A3']);
  } finally { await duck.close(ro); }
});

test('files: past maxRows the run stops, naming the limit', async function() {
  var file = await writeFile('items.csv', CSV);
  var r = await run({ sourceKind: 'files', source: { sourceType: 'local', sourcePath: file, format: 'csv' },
    targetTable: tempTable('mv_cap'), maxRows: 2 });
  assert.strictEqual(r.result.status, 'failed');
  assert.strictEqual(r.result.error.code, 'TOO_MANY_ROWS');
  assert.match(r.result.error.message, /This Files source has more than 2 rows/);
});

test('database: handed to db-move — the same rows, mapping and log as db-move itself', async function() {
  var src = tempTable('mv_src');
  await pool.query('CREATE TABLE ' + driver.quoteIdent(src) + ' (id int primary key, city text, amount numeric(10,2))');
  await pool.query('INSERT INTO ' + driver.quoteIdent(src) + " VALUES (1,'Pune',10.50),(2,'Delhi',20.00),(3,'Goa',5.25)");
  var viaMove = tempTable('mv_db');
  var r = await run({
    sourceKind: 'database', sourceDbType: 'postgres', sourceConnection: CONN,
    source: { mode: 'table', table: src },
    columns: [{ from: 'id' }, { from: 'city', to: 'town' }],
    window: { column: 'id', from: 2 },
    targetTable: viaMove, movementId: 'mv_test_db'
  });
  assert.strictEqual(r.result.status, 'success', r.result.error && r.result.error.message);
  var rows = await rowsOf(viaMove, 'id');
  assert.deepStrictEqual(rows.map(function(x) { return [Number(x.id), x.town]; }), [[2, 'Delhi'], [3, 'Goa']]);
  assert.ok(!('amount' in rows[0]));
  assert.match(r.result.output.sourceSql, /WHERE/);
  assert.ok(r.lines.some(function(l) { return /^SQL: SELECT "id" AS "id", "city" AS "town"/.test(l); }), r.lines.join('\n'));
  // What db-move takes from a database movement: the source settings, flat.
  var input = move._dbMoveInput({ sourceDbType: 'postgres', sourceConnection: CONN, source: { mode: 'query', sql: 'SELECT 1', where: 'x = 1' }, targetTable: 't' });
  assert.strictEqual(input.mode, 'query');
  assert.strictEqual(input.sql, 'SELECT 1');
  assert.strictEqual(input.where, 'x = 1');
  assert.ok(dbMove.inputSchema.some(function(f) { return f.name === 'where'; }));
});

test('refused before anything is read: an unknown kind, a service with no connection, upsert with no key', async function() {
  var table = tempTable('mv_refused');
  var unknown = await run({ sourceKind: 'mongo', targetTable: table });
  assert.strictEqual(unknown.result.status, 'failed');
  assert.strictEqual(unknown.result.error.code, 'SOURCE_KIND_UNKNOWN');
  var noConn = await run({ sourceKind: 'shopify', source: { dataset: 'sessions', measures: ['sessions'] }, targetTable: table });
  assert.strictEqual(noConn.result.error.code, 'CONNECTION_REQUIRED');
  var file = await writeFile('items.csv', CSV);
  var noKey = await run({ sourceKind: 'files', source: { sourceType: 'local', sourcePath: file, format: 'csv' }, targetTable: table, writeMode: 'upsert' });
  assert.match(noKey.result.error.message, /upsert" requires primaryKeys/);
  assert.strictEqual((await pool.query("SELECT to_regclass($1) AS t", [table])).rows[0].t, null, 'no table was made');
});

test('sample: the first rows and their columns, then the read stops', async function() {
  var lines = ['n,label'];
  for (var i = 1; i <= 50000; i++) lines.push(i + ',row ' + i);
  var file = await writeFile('big.csv', lines.join('\n'));
  var s = await sources.sample('files', { sourceType: 'local', sourcePath: file, format: 'csv' }, {}, 5);
  assert.deepStrictEqual(s.columns, ['n', 'label']);
  assert.strictEqual(s.rows.length, 5);
  assert.strictEqual(String(s.rows[4].label), 'row 5');
  await assert.rejects(sources.sample('database', {}, {}, 5), { code: 'SAMPLE_BY_QUERY' });
});

test('kinds: every source kind, and what each asks for', function() {
  assert.deepStrictEqual(sources.kinds().map(function(k) { return k.kind; }), ['database', 'files', 'google-sheets', 'shopify', 'meta-ads']);
  var sheets = sources.readerFor('google-sheets').inputs.map(function(f) { return f.name; });
  assert.deepStrictEqual(sheets, ['spreadsheet', 'sheet', 'headerRow']);
  var files = sources.readerFor('files').inputs.map(function(f) { return f.name; });
  assert.deepStrictEqual(files, ['sourceType', 'sourcePath', 'sourceConfig', 'format', 'formatConfig']);
  assert.ok(!sources.readerFor('shopify').inputs.some(function(f) { return f.name === 'targetTable' || f.name === 'connection'; }));
});
