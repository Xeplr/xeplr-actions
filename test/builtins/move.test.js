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

test('files: the same file again is not loaded twice; Replace loads it again; an upsert is refused', async function() {
  var table = tempTable('mv_modes');
  var src = { sourceType: 'local', sourcePath: await writeFile('a.csv', CSV), format: 'csv' };
  assert.strictEqual((await run({ sourceKind: 'files', source: src, targetTable: table })).result.status, 'success');
  var again = await run({ sourceKind: 'files', source: src, targetTable: table, writeMode: 'append' });
  assert.strictEqual(again.result.output.completed, 0);
  assert.strictEqual((await rowsOf(table)).length, 3);

  var rep = await run({ sourceKind: 'files', source: src, targetTable: table, writeMode: 'replace' });
  assert.strictEqual(rep.result.status, 'success', rep.result.error && rep.result.error.message);
  assert.strictEqual(rep.result.output.truncated, true);
  assert.strictEqual((await rowsOf(table)).length, 3);

  var up = await run({ sourceKind: 'files', source: src, targetTable: table, writeMode: 'upsert', primaryKeys: ['sku'] });
  assert.strictEqual(up.result.status, 'failed');
  assert.strictEqual(up.result.error.code, 'FILES_NO_UPSERT');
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

// THE HOST'S CHANGE (system.changeRows, lib/move/change.js): read → change →
// mapping → write. Here a group-and-total the way BI's report designer
// would hand one in: it needs every row, and makes a column the source has not.
async function totalByCity(rows) {
  var by = {};
  for await (var r of rows) {
    var k = r.city;
    by[k] = by[k] || { city: k, orders: 0, total: 0 };
    by[k].orders += 1;
    by[k].total += Number(r.amount);
  }
  return Object.keys(by).sort().map(function(k) { return by[k]; });
}

test('database + a change: every source column read, grouped, then the mapping names the changed columns', async function() {
  var src = tempTable('mv_src');
  await pool.query('CREATE TABLE ' + driver.quoteIdent(src) + ' (id int primary key, city text, amount numeric(10,2))');
  await pool.query('INSERT INTO ' + driver.quoteIdent(src) + " VALUES (1,'Pune',10.50),(2,'Delhi',20.00),(3,'Pune',5.25),(4,'Goa',1.00)");
  var out = tempTable('mv_dbchg');
  var seen = null;
  var r = await run({
    sourceKind: 'database', sourceDbType: 'postgres', sourceConnection: CONN,
    source: { mode: 'table', table: src },
    // `amount` is not in the mapping, yet the change needs it: it is read anyway.
    columns: [{ from: 'city', to: 'town' }, { from: 'total', to: 'sales' }],
    window: { column: 'id', from: 2 },
    targetTable: out, movementId: 'mv_test_dbchg'
  }, { changeRows: function(rows) { seen = true; return totalByCity(rows); } });
  assert.strictEqual(r.result.status, 'success', r.result.error && r.result.error.message);
  assert.ok(seen);
  var rows = await rowsOf(out, 'town');
  assert.deepStrictEqual(rows.map(function(x) { return [x.town, Number(x.sales)]; }), [['Delhi', 20], ['Goa', 1], ['Pune', 5.25]],
    'the window still applies at the source (id ≥ 2), then the rows are grouped');
  assert.ok(!('orders' in rows[0]), 'a changed column the mapping leaves out is not written');
  assert.ok(r.lines.some(function(l) { return /^SQL: SELECT \*/.test(l) || /^SQL: SELECT .*"amount"/.test(l); }), r.lines.join('\n'));
  assert.ok(r.lines.includes('Changing the rows before they are written'));
});

test('files + a change: each file changed on its own, so each still replaces only its own rows', async function() {
  var a = await writeFile('a.csv', ['city,amount', 'Pune,10', 'Pune,5', 'Goa,1'].join('\n'));
  var out = tempTable('mv_fchg');
  var r = await run({
    sourceKind: 'files', source: { sourceType: 'local', sourcePath: a, format: 'csv' },
    targetTable: out, movementId: 'mv_test_fchg'
  }, { changeRows: totalByCity });
  assert.strictEqual(r.result.status, 'success', r.result.error && r.result.error.message);
  var rows = await rowsOf(out, 'city');
  assert.deepStrictEqual(rows.map(function(x) { return [x.city, Number(x.orders), Number(x.total), x.source_file]; }),
    [['Goa', 1, 1, a], ['Pune', 2, 15, a]]);
});

test('otherColumns keep: a month that first appears next run lands as a new column; named ones still renamed', async function() {
  var file = await writeFile('sales.csv', ['city,month,amount', 'Pune,Jan,10', 'Goa,Jan,1'].join('\n'));
  var out = tempTable('mv_keep');
  // A pivot as the report designer makes one: a column per month, from the values.
  async function acrossMonths(rows) {
    var by = {};
    for await (var r of rows) { by[r.city] = by[r.city] || { city: r.city }; by[r.city][r.month] = (by[r.city][r.month] || 0) + Number(r.amount); }
    return Object.keys(by).sort().map(function(k) { return by[k]; });
  }
  var input = { sourceKind: 'files', source: { sourceType: 'local', sourcePath: file, format: 'csv' }, targetTable: out, writeMode: 'replace',
    columns: [{ from: 'city', to: 'town' }, { from: 'Jan' }], otherColumns: 'keep' };
  var r = await run(input, { changeRows: acrossMonths });
  assert.strictEqual(r.result.status, 'success', r.result.error && r.result.error.message);
  await fsp.writeFile(file, ['city,month,amount', 'Pune,Jan,10', 'Pune,Feb,7', 'Goa,Feb,2'].join('\n'));
  r = await run(input, { changeRows: acrossMonths });
  assert.strictEqual(r.result.status, 'success', r.result.error && r.result.error.message);
  var rows = await rowsOf(out, 'town');
  assert.deepStrictEqual(rows.map(function(x) { return [x.town, x.Jan == null ? null : Number(x.Jan), x.Feb == null ? null : Number(x.Feb)]; }),
    [['Goa', null, 2], ['Pune', 10, 7]], 'Feb, never in the mapping, is a column now');
  assert.ok(!('city' in rows[0]), 'a column the mapping renames is not kept twice');

  // A DuckDB file target (staged loads of its own): the new column lands there too.
  var duckFile = path.join(path.dirname(file), 'keep.duckdb');
  await fsp.writeFile(file, ['city,month,amount', 'Pune,Jan,10'].join('\n'));
  var duckIn = Object.assign({}, input, { targetDbType: 'duckdb', targetConnection: { file: duckFile, access: 'rw' }, targetTable: 'by_city' });
  r = await run(duckIn, { changeRows: acrossMonths });
  assert.strictEqual(r.result.status, 'success', r.result.error && r.result.error.message);
  await fsp.writeFile(file, ['city,month,amount', 'Pune,Jan,10', 'Pune,Feb,7'].join('\n'));
  r = await run(duckIn, { changeRows: acrossMonths });
  assert.strictEqual(r.result.status, 'success', r.result.error && r.result.error.message);
  var ro = await duck.connect({ file: duckFile, access: 'ro' });
  try {
    var got = await duck.query(ro, 'SELECT town, "Jan", "Feb" FROM by_city', []);
    assert.deepStrictEqual(got.rows.map(function(x) { return [x.town, Number(x.Jan), Number(x.Feb)]; }), [['Pune', 10, 7]]);
  } finally { await duck.close(ro); }
  await fsp.writeFile(file, ['city,month,amount', 'Pune,Jan,10', 'Pune,Feb,7', 'Goa,Feb,2'].join('\n'));

  // Without keep, an unnamed column is left out, as before.
  var dropped = tempTable('mv_drop');
  r = await run(Object.assign({}, input, { targetTable: dropped, otherColumns: undefined }), { changeRows: acrossMonths });
  assert.ok(!('Feb' in (await rowsOf(dropped))[0]));
});

test('database + otherColumns keep (no change): every source column, the named ones renamed', async function() {
  var src = tempTable('mv_src');
  await pool.query('CREATE TABLE ' + driver.quoteIdent(src) + ' (id int primary key, city text, amount numeric(10,2))');
  await pool.query('INSERT INTO ' + driver.quoteIdent(src) + " VALUES (1,'Pune',10.50)");
  var out = tempTable('mv_dbkeep');
  var r = await run({ sourceKind: 'database', sourceDbType: 'postgres', sourceConnection: CONN, source: { mode: 'table', table: src },
    columns: [{ from: 'city', to: 'town' }], otherColumns: 'keep', targetTable: out });
  assert.strictEqual(r.result.status, 'success', r.result.error && r.result.error.message);
  var row = (await rowsOf(out))[0];
  assert.ok(row.town === 'Pune' && Number(row.id) === 1 && Number(row.amount) === 10.5 && !('city' in row), JSON.stringify(row));
});

test('a change that gives back no rows is refused, and nothing is written', async function() {
  var file = await writeFile('items.csv', CSV);
  var out = tempTable('mv_badchg');
  var r = await run({ sourceKind: 'files', source: { sourceType: 'local', sourcePath: file, format: 'csv' }, targetTable: out },
    { changeRows: function() { return 42; } });
  assert.strictEqual(r.result.status, 'failed');
  assert.match(r.result.error.message, /gave back no rows/);
  var there = (await pool.query('SELECT to_regclass($1) AS t', [out])).rows[0].t;
  assert.ok(!there || (await rowsOf(out)).length === 0, 'no rows reached the target');
});

test('refused before anything is read: an unknown kind, a service with no connection, upsert with no key', async function() {
  var table = tempTable('mv_refused');
  var unknown = await run({ sourceKind: 'mongo', targetTable: table });
  assert.strictEqual(unknown.result.status, 'failed');
  assert.strictEqual(unknown.result.error.code, 'SOURCE_KIND_UNKNOWN');
  var noConn = await run({ sourceKind: 'shopify', source: { dataset: 'sessions', measures: ['sessions'] }, targetTable: table });
  assert.strictEqual(noConn.result.error.code, 'CONNECTION_REQUIRED');
  var file = await writeFile('items.csv', CSV);
  var noKey = await run({ sourceKind: 'google-sheets', sourceConnection: { baseUrl: 'https://sheets.googleapis.com/v4' },
    source: { spreadsheet: 'x' }, targetTable: table, writeMode: 'upsert' });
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

// A real .xlsx with two sheets, inline strings — the way a workbook with tabs is stored.
function writeTwoSheets(file) {
  var fflate = require('fflate');
  var sheet = function(rows) {
    return '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
      rows.map(function(r, i) { return '<row r="' + (i + 1) + '">' + r.map(function(v, j) {
        return '<c r="' + String.fromCharCode(65 + j) + (i + 1) + '" t="inlineStr"><is><t>' + v + '</t></is></c>'; }).join('') + '</row>'; }).join('') +
      '</sheetData></worksheet>';
  };
  var ws = 'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml';
  var files = {
    '[Content_Types].xml': '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="' + ws + '"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="' + ws + '"/></Types>',
    '_rels/.rels': '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
    'xl/workbook.xml': '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
      'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Orders" sheetId="1" r:id="rId1"/><sheet name="Customers" sheetId="2" r:id="rId2"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/></Relationships>',
    'xl/worksheets/sheet1.xml': sheet([['order_id', 'city'], ['1', 'Pune']]),
    'xl/worksheets/sheet2.xml': sheet([['name', 'tier'], ['Asha', 'gold'], ['Ravi', 'silver']])
  };
  var zipped = {};
  Object.keys(files).forEach(function(k) { zipped[k] = fflate.strToU8(files[k]); });
  return fsp.writeFile(file, Buffer.from(fflate.zipSync(zipped)));
}

test('parts: an Excel file\'s sheets (one file, or a folder\'s first); no parts for a CSV', async function() {
  var csv = await writeFile('a.csv', CSV);
  var dir = path.dirname(csv);
  var book = path.join(dir, 'book_1.xlsx');
  await writeTwoSheets(book);
  assert.deepStrictEqual(await sources.parts('files', { sourceType: 'local', sourcePath: book, format: 'excel' }), ['Orders', 'Customers']);
  assert.deepStrictEqual(await sources.parts('files', { sourceType: 'local', folder: dir, pattern: 'book_*.xlsx', format: 'excel' }), ['Orders', 'Customers']);
  assert.deepStrictEqual(await sources.parts('files', { sourceType: 'local', folder: dir, pattern: 'none_*.xlsx', format: 'excel' }), []);
  assert.strictEqual(await sources.parts('files', { sourceType: 'local', sourcePath: csv, format: 'csv' }), null);
  assert.strictEqual(await sources.parts('shopify', {}), null);
  // …and each sheet reads on its own, as a tab of a move would.
  var got = await sources.sample('files', { sourceType: 'local', sourcePath: book, format: 'excel', formatConfig: { sheet: 'Customers' } }, {}, 10);
  assert.deepStrictEqual(got.columns, ['name', 'tier']);
  assert.strictEqual(got.rows.length, 2);
});

test('kinds: every source kind, and what each asks for', function() {
  assert.deepStrictEqual(sources.kinds().map(function(k) { return k.kind; }), ['database', 'files', 'google-sheets', 'shopify', 'meta-ads']);
  var sheets = sources.readerFor('google-sheets').inputs.map(function(f) { return f.name; });
  assert.deepStrictEqual(sheets, ['spreadsheet', 'sheet', 'headerRow']);
  var files = sources.readerFor('files').inputs.map(function(f) { return f.name; });
  assert.deepStrictEqual(files, ['sourceType', 'sourcePath', 'sourceConfig', 'format', 'formatConfig', 'folder', 'pattern', 'fileColumn']);
  assert.ok(!sources.readerFor('shopify').inputs.some(function(f) { return f.name === 'targetTable' || f.name === 'connection'; }));
});
