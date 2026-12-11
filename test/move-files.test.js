// Files moved into a table, each ONCE — and a staged range replace — on every
// target: a real DuckDB file always; real Postgres, MySQL and SQL Server when
// their settings are given (PG_*, MYSQL_*, MSSQL_* — test/helpers/databases.js).
//
//   a folder's matching files load, each row carrying its file;
//   run again: nothing new, the table untouched;
//   a file that changes replaces ONLY its own rows; a new file adds its rows;
//   Replace loads every file again and starts the record over;
//   the rows and the record of loaded files land in ONE transaction;
//   "re-read the last N days" (replaceFrom) replaces from the earliest staged day.
var test = require('node:test');
var assert = require('node:assert');
var fsp = require('fs/promises');
var path = require('path');

var db = require('./helpers/databases');
var actions = require('../index');
var move = require('../lib/builtins/move');
var dataDir = require('../lib/dataDir');
var staging = require('../lib/drivers/db/staging');
var { placeholders } = require('../lib/drivers/db/procedure');
var { upload } = require('../lib/uploader');
var { SqlQueue } = require('@xeplr/utils/lib/queue');
var files = require('../lib/move/files');

var DB = 'xeplr_actions_test';

async function makeDatabase(kind) {
  var c = db.config(kind);
  if (kind === 'pg') {
    var pg = require('pg');
    var admin = new pg.Pool(Object.assign({}, c, { database: 'postgres', connectionTimeoutMillis: 3000 }));
    var has = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [DB]);
    if (!has.rows.length) await admin.query('CREATE DATABASE ' + DB);
    await admin.end();
  } else if (kind === 'mysql') {
    var my = await require('mysql2/promise').createConnection({ host: c.host, port: c.port, user: c.user, password: c.password });
    await my.query('CREATE DATABASE IF NOT EXISTS ' + DB);
    await my.end();
  } else if (kind === 'mssql') {
    var sql = require('mssql');
    var pool = await sql.connect({ server: c.host, port: c.port, user: c.user, password: c.password,
      options: { encrypt: true, trustServerCertificate: true } });
    await pool.request().query("IF DB_ID('" + DB + "') IS NULL CREATE DATABASE " + DB);
    await pool.close();
  }
}

// Every target there is here: [{ name, dbType, driver, connection, skip }].
function targets(dir) {
  return [
    { name: 'DuckDB', dbType: 'duckdb', kind: null, connection: function() { return { file: path.join(dir, 't.duckdb'), access: 'rw' }; } },
    { name: 'Postgres', dbType: 'postgres', kind: 'pg' },
    { name: 'MySQL', dbType: 'mysql', kind: 'mysql' },
    { name: 'SQL Server', dbType: 'mssql', kind: 'mssql' }
  ].map(function(t) {
    t.driver = require('../lib/drivers/db').getDriver(t.dbType);
    t.skip = t.kind ? (db.missing([t.kind]) || false) : false;
    if (t.kind) {
      t.connection = function() {
        var c = db.config(t.kind, DB);
        if (t.kind === 'mssql') c.options = { encrypt: true, trustServerCertificate: true };
        return c;
      };
    }
    return t;
  });
}

function tableName() { return 'mf_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }

async function run(target, table, source, extra) {
  actions.clear();
  actions.register(move);
  var lines = [];
  var r = await actions.runAction({
    name: 'move',
    input: Object.assign({ sourceKind: 'files', source: source, targetDbType: target.dbType,
      targetConnection: target.connection(), targetTable: table }, extra || {}),
    system: { log: function(text) { lines.push(text); } }
  });
  assert.strictEqual(r.status, 'success', (r.error && r.error.message) + '\n' + lines.join('\n'));
  return { output: r.output, lines: lines };
}

async function withPool(target, fn) {
  var pool = await target.driver.connect(target.connection());
  try { return await fn(pool); } finally { await target.driver.close(pool); }
}

async function rowsOf(target, table) {
  return withPool(target, async function(pool) {
    var q = target.driver.quoteIdent;
    var r = await target.driver.query(pool, 'SELECT sku, qty, source_file FROM ' + q(table), []);
    return r.rows.map(function(x) { return x.source_file + ':' + x.sku + '=' + Number(x.qty); }).sort();
  });
}

async function dropAll(target, table) {
  await withPool(target, async function(pool) {
    var q = target.driver.quoteIdent;
    for (var t of [table + '__xeplr_staging', table + '_import_errors', table]) {
      await target.driver.query(pool, 'DROP TABLE IF EXISTS ' + q(t), []).catch(function() {});
    }
    await target.driver.query(pool, 'DELETE FROM ' + q('__xeplr_files') + ' WHERE target_table = ' + placeholders(target.dbType)(0), [table]).catch(function() {});
  });
}

test('pattern: * and ? without case; empty matches every file', function() {
  var m = files.matcher('Sales_*.CSV');
  assert.ok(m('sales_jan.csv'));
  assert.ok(!m('sales_jan.csv.bak'));
  assert.ok(files.matcher('a?.csv')('a1.csv'));
  assert.ok(!files.matcher('a?.csv')('a12.csv'));
  assert.ok(files.matcher('')('anything'));
  assert.ok(files.matcher('x(1).csv')('x(1).csv'), 'regex characters are plain');
});

test('which files: new ones, and loaded ones whose size or time changed', function() {
  var listed = [{ path: 'f/a.csv', size: 10, modified: 't1' }, { path: 'f/b.csv', size: 20, modified: 't2' }, { path: 'f/c.csv', size: 5, modified: 't3' }];
  var loaded = [{ path: 'f/a.csv', size: 10, modified: 't1' }, { path: 'f/b.csv', size: 21, modified: 't2' }];
  assert.deepStrictEqual(files.pickNew(listed, loaded).map(function(f) { return f.path; }), ['f/b.csv', 'f/c.csv']);
});

targets().forEach(function(t) {
  test(t.name + ': a folder\'s files load once; a changed file replaces only its own rows; Replace starts over',
    { skip: t.skip }, async function() {
      if (t.kind) await makeDatabase(t.kind);
      var dir = await fsp.mkdtemp(path.join(dataDir.tenantFolder(), 'mf-'));
      var target = targets(dir).filter(function(x) { return x.name === t.name; })[0];
      var folder = path.join(dir, 'in');
      await fsp.mkdir(folder);
      await fsp.writeFile(path.join(folder, 'sales_a.csv'), 'sku,qty\nA1,1\nA2,2\n');
      await fsp.writeFile(path.join(folder, 'sales_b.csv'), 'sku,qty\nB1,10\n');
      await fsp.writeFile(path.join(folder, 'notes.txt'), 'not a sales file');
      var source = { sourceType: 'local', folder: folder, pattern: 'sales_*.csv', format: 'csv' };
      var table = tableName();
      var shown = folder.replace(/\\/g, '/');
      try {
        var first = await run(target, table, source);
        assert.deepStrictEqual(first.output.files, [shown + '/sales_a.csv', shown + '/sales_b.csv']);
        assert.deepStrictEqual(await rowsOf(target, table),
          [shown + '/sales_a.csv:A1=1', shown + '/sales_a.csv:A2=2', shown + '/sales_b.csv:B1=10']);

        var again = await run(target, table, source);
        assert.strictEqual(again.output.completed, 0);
        assert.ok(again.lines.some(function(l) { return /^Nothing new/.test(l); }), again.lines.join('\n'));

        // b changes (one more row, so its size changes too); c is new.
        await fsp.writeFile(path.join(folder, 'sales_b.csv'), 'sku,qty\nB1,11\nB2,12\n');
        await fsp.writeFile(path.join(folder, 'sales_c.csv'), 'sku,qty\nC1,100\n');
        var third = await run(target, table, source);
        assert.deepStrictEqual(third.output.files, [shown + '/sales_b.csv', shown + '/sales_c.csv']);
        assert.strictEqual(third.output.merged.replaced, 1, 'b\'s one old row went');
        assert.deepStrictEqual(await rowsOf(target, table), [
          shown + '/sales_a.csv:A1=1', shown + '/sales_a.csv:A2=2',
          shown + '/sales_b.csv:B1=11', shown + '/sales_b.csv:B2=12', shown + '/sales_c.csv:C1=100']);

        var record = await withPool(target, function(pool) { return staging.loadedFiles(target.driver, pool, table, placeholders(target.dbType)); });
        assert.deepStrictEqual(record.map(function(f) { return f.path; }).sort(),
          [shown + '/sales_a.csv', shown + '/sales_b.csv', shown + '/sales_c.csv']);
        assert.ok(record.every(function(f) { return f.size > 0 && f.modified && f.movementId; }));

        // Replace: every file again, a takes a new value, the record starts over.
        await fsp.writeFile(path.join(folder, 'sales_a.csv'), 'sku,qty\nA1,5\n');
        await fsp.unlink(path.join(folder, 'sales_c.csv'));
        var all = await run(target, table, source, { writeMode: 'replace' });
        assert.deepStrictEqual(all.output.files, [shown + '/sales_a.csv', shown + '/sales_b.csv']);
        assert.deepStrictEqual(await rowsOf(target, table),
          [shown + '/sales_a.csv:A1=5', shown + '/sales_b.csv:B1=11', shown + '/sales_b.csv:B2=12']);
        var after = await withPool(target, function(pool) { return staging.loadedFiles(target.driver, pool, table, placeholders(target.dbType)); });
        assert.deepStrictEqual(after.map(function(f) { return f.path; }).sort(), [shown + '/sales_a.csv', shown + '/sales_b.csv']);
      } finally {
        await dropAll(target, table);
      }
    });

  test(t.name + ': a load that fails in its move changes neither the rows nor the record', { skip: t.skip }, async function() {
    if (t.kind) await makeDatabase(t.kind);
    var dir = await fsp.mkdtemp(path.join(dataDir.tenantFolder(), 'mf-'));
    var target = targets(dir).filter(function(x) { return x.name === t.name; })[0];
    var folder = path.join(dir, 'in');
    await fsp.mkdir(folder);
    await fsp.writeFile(path.join(folder, 'a.csv'), 'sku,qty\nA1,1\n');
    var source = { sourceType: 'local', folder: folder, format: 'csv' };
    var table = tableName();
    try {
      await run(target, table, source);
      await fsp.writeFile(path.join(folder, 'a.csv'), 'sku,qty\nA1,2\nA2,3\n');
      // The move fails after the old rows are deleted (see staging_fail).
      var before = await rowsOf(target, table);
      var r = await staging_fail(target, table, source);
      assert.strictEqual(r.status, 'failed', 'the move was made to fail');
      assert.deepStrictEqual(await rowsOf(target, table), before, 'the old rows are still there');
      var record = await withPool(target, function(pool) { return staging.loadedFiles(target.driver, pool, table, placeholders(target.dbType)); });
      assert.strictEqual(record.length, 1);
      assert.strictEqual(record[0].size, 'sku,qty\nA1,1\n'.length, 'the record still says the old file');
    } finally {
      await dropAll(target, table);
    }
  });

  test(t.name + ': re-read the last days — the rows from the earliest staged day on are replaced, in one move',
    { skip: t.skip }, async function() {
      if (t.kind) await makeDatabase(t.kind);
      var dir = await fsp.mkdtemp(path.join(dataDir.tenantFolder(), 'mf-'));
      var target = targets(dir).filter(function(x) { return x.name === t.name; })[0];
      var table = tableName();
      async function load(rows, opts) {
        return withPool(target, async function(pool) {
          var connections = {}; connections[table] = pool;
          var queue = new SqlQueue({ connections: connections, concurrency: 1, maxAttempts: 1,
            executor: async function(item, conn) { await target.driver.query(conn, item.sql, item.params || []); } });
          async function* gen() { for (var r of rows) yield r; }
          try {
            return await upload(Object.assign({ source: gen(), driver: target.driver, connection: pool, targetTable: table,
              movementId: 'mv_' + Math.random().toString(36).slice(2, 8), queue: queue, batchSize: 10 }, opts || {}));
          } finally { queue.stop(); }
        });
      }
      try {
        await load([{ day: '2026-12-01', n: 1 }, { day: '2026-12-02', n: 2 }, { day: '2026-12-03', n: 3 }]);
        var r = await load([{ day: '2026-12-02', n: 20 }, { day: '2026-12-03', n: 30 }, { day: '2026-12-04', n: 40 }],
          { replaceFrom: { column: 'day' } });
        assert.deepStrictEqual(r.merged, { inserted: 3, replaced: 2 });
        var got = await withPool(target, async function(pool) {
          return (await target.driver.query(pool, 'SELECT n FROM ' + target.driver.quoteIdent(table), [])).rows.map(function(x) { return Number(x.n); }).sort(function(a, b) { return a - b; });
        });
        assert.deepStrictEqual(got, [1, 20, 30, 40]);
      } finally {
        await dropAll(target, table);
      }
    });
});

// A move made to fail inside its one transaction, after the changed file's
// old rows were deleted: a record row no database takes, written by the last
// statement of the transaction.
async function staging_fail(target, table, source) {
  actions.clear();
  actions.register(move);
  var listSourceFiles = files.listSourceFiles;
  files.listSourceFiles = async function(s) {
    var got = await listSourceFiles(s);
    // Not a number (Postgres, DuckDB refuse it); and a modified time longer
    // than its column (MySQL, SQL Server refuse that — SQL Server's driver
    // sends a non-number as NULL).
    return got.map(function(f) { return Object.assign({}, f, { size: 'not a size', modified: f.modified + '#'.repeat(100) }); });
  };
  try {
    return await actions.runAction({ name: 'move', input: { sourceKind: 'files', source: source, targetDbType: target.dbType,
      targetConnection: target.connection(), targetTable: table } });
  } finally {
    files.listSourceFiles = listSourceFiles;
  }
}
