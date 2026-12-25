// "Continue from the copy's highest value" after a run that was STOPPED midway,
// on each real database (Postgres, MySQL, SQL Server — PG_*, MYSQL_*, MSSQL_*;
// skipped when unset).
//
// The source's dates are in random order on disk. A first load (upsert, a
// window with a column and no end) is stopped after a few batches; the next
// run starts from MAX(created_at) of what the copy holds, as BI's watermark
// run does. Read unordered, the copy's highest value sits far above rows that
// never arrived and they are skipped for good. Read in order (the default for
// such a window), nothing is lost.
var assert = require('node:assert');
var nodeTest = require('node:test');
var runAction = require('../../lib/runner').runAction;
var dbMove = require('../../lib/builtins/db/move');
var drivers = require('../../lib/drivers/db');
var dbs = require('../helpers/databases');

var DB = 'xeplr_actions_test';
var ROWS = 12000;
var BATCH = 500;

nodeTest('which runs read in order', function() {
  var open = { mode: 'table', table: 't', window: { column: 'created_at', from: null } };
  assert.equal(dbMove.readsInOrder(open, 'upsert'), true, 'continuing from a value, written as it goes');
  assert.equal(dbMove.readsInOrder(Object.assign({}, open, { window: { column: 'c', from: 'x', to: 'y' } }), 'append'), false, 'a range with an end is redone whole');
  assert.equal(dbMove.readsInOrder(Object.assign({}, open, { staged: true }), 'append'), false, 'staged lands whole or not at all');
  assert.equal(dbMove.readsInOrder(open, 'replace'), false);
  assert.equal(dbMove.readsInOrder({ mode: 'table', table: 't' }, 'append'), false, 'no window');
  assert.equal(dbMove.readsInOrder({ mode: 'table', table: 't', window: { columns: [{ column: 'a' }, { column: 'b' }] } }, 'upsert'), false);
  assert.equal(dbMove.readsInOrder({ mode: 'procedure', sql: 'p', window: { column: 'c', fromParam: 'f' } }, 'append'), false);
  assert.equal(dbMove.readsInOrder(Object.assign({}, open, { ordered: false }), 'upsert'), false, 'false = never');
  assert.equal(dbMove.readsInOrder(Object.assign({}, open, { ordered: true, window: { column: 'c', from: 'x', to: 'y' } }), 'append'), true, 'true = always');
  assert.throws(function() { dbMove.readsInOrder({ mode: 'table', table: 't', ordered: true, window: { columns: [{ column: 'a' }] } }, 'upsert'); }, /one column/);
  assert.throws(function() { dbMove.readsInOrder({ mode: 'procedure', sql: 'p', ordered: true, window: { column: 'c' } }, 'upsert'); }, /procedure/);

  var pg = drivers.getDriver('postgres');
  var plan = dbMove.buildSourcePlan(pg, { mode: 'table', table: 'events', window: { column: 'created_at', from: '2025-01-01' }, where: 'v IS NOT NULL' }, { ordered: true });
  assert.equal(plan.sql, 'SELECT * FROM "events" WHERE "created_at" >= $1 AND (v IS NOT NULL) ORDER BY "created_at"');
  assert.equal(dbMove.buildSourcePlan(pg, { mode: 'table', table: 'events', window: { column: 'created_at', from: null } }).sql, 'SELECT * FROM "events"');
});

var KINDS = [
  { kind: 'pg', dbType: 'postgres', ddl: 'CREATE TABLE gap_src (id INT PRIMARY KEY, created_at TIMESTAMPTZ, v TEXT)' },
  { kind: 'mysql', dbType: 'mysql', ddl: 'CREATE TABLE gap_src (id INT PRIMARY KEY, created_at DATETIME, v VARCHAR(40))' },
  { kind: 'mssql', dbType: 'mssql', ddl: 'CREATE TABLE gap_src (id INT PRIMARY KEY, created_at DATETIME2, v NVARCHAR(40))' }
];

function stamp(seconds) {
  return new Date(Date.UTC(2025, 0, 1) + seconds * 1000).toISOString().replace('T', ' ').replace('.000Z', '');
}

KINDS.forEach(function(k) {
  var test = dbs.testWith(k.kind);
  var driver = drivers.getDriver(k.dbType);
  var conn = dbs.config(k.kind, DB);
  var pool;

  function drop(name) {
    return driver.query(pool, k.kind === 'mssql' ? "IF OBJECT_ID('" + name + "') IS NOT NULL DROP TABLE " + name : 'DROP TABLE IF EXISTS ' + name, []);
  }
  async function one(sql) { return (await driver.query(pool, sql, [])).rows[0]; }

  // A first load stopped after a few batches, then a run from the copy's MAX.
  async function stoppedThenContinued(target, extra) {
    await drop(target);
    var base = Object.assign({ sourceDbType: k.dbType, sourceConnection: conn, mode: 'table', table: 'gap_src',
      targetDbType: k.dbType, targetConnection: conn, targetTable: target,
      writeMode: 'upsert', primaryKeys: ['id'], batchSize: BATCH }, extra || {});
    // Stopped once the copy holds a few batches — written, not merely read.
    var ctl = new AbortController();
    var watching = setInterval(function() {
      one('SELECT COUNT(*) AS n FROM ' + target).then(function(r) { if (Number(r.n) >= BATCH * 3) ctl.abort(); }, function() {});
    }, 10);
    var first = await runAction({ action: dbMove, system: { signal: ctl.signal },
      input: Object.assign({}, base, { window: { column: 'created_at', from: null }, movementId: target + '_1' }) })
      .finally(function() { clearInterval(watching); });
    assert.equal(first.error && first.error.code, 'STOPPED', 'the first load was stopped: ' + JSON.stringify(first.error));
    var got = await one('SELECT COUNT(*) AS n, MAX(created_at) AS mx FROM ' + target);
    assert.ok(Number(got.n) > 0 && Number(got.n) < ROWS, 'part of it was written (' + got.n + ')');
    var next = await runAction({ action: dbMove, system: {},
      input: Object.assign({}, base, { window: { column: 'created_at', from: got.mx }, movementId: target + '_2' }) });
    assert.equal(next.status, 'success', next.error && next.error.message);
    var missing = await one('SELECT COUNT(*) AS n FROM gap_src s WHERE NOT EXISTS (SELECT 1 FROM ' + target + ' c WHERE c.id = s.id)');
    return { missing: Number(missing.n), sql: next.output.sourceSql };
  }

  test.before(async function() {
    await dbs.ensureDatabase(k.kind, DB);
    pool = await driver.connect(conn);
    await drop('gap_src');
    await driver.query(pool, k.ddl, []);
    // ids 1..ROWS on disk; their dates a random order of ROWS distinct seconds.
    var seconds = [];
    for (var s = 0; s < ROWS; s++) seconds.push(s);
    for (var i = seconds.length - 1; i > 0; i--) { var j = Math.floor(Math.random() * (i + 1)); var t = seconds[i]; seconds[i] = seconds[j]; seconds[j] = t; }
    for (var start = 0; start < ROWS; start += 1000) {
      var values = [];
      for (var id = start; id < Math.min(start + 1000, ROWS); id++) values.push('(' + (id + 1) + ", '" + stamp(seconds[id]) + "', 'r" + (id + 1) + "')");
      await driver.query(pool, 'INSERT INTO gap_src (id, created_at, v) VALUES ' + values.join(', '), []);
    }
  });
  test.after(async function() {
    if (!pool) return;
    await drop('gap_unordered');
    await drop('gap_ordered');
    await drop('gap_src');
    await driver.close(pool);
  });

  test(k.kind + ': read unordered, a stopped first load leaves rows the next run never reads', async function() {
    var r = await stoppedThenContinued('gap_unordered', { ordered: false });
    assert.ok(r.missing > 0, 'the gap this fixes is real on ' + k.kind + ' (' + r.missing + ' missing)');
    assert.doesNotMatch(r.sql, /ORDER BY/);
  });

  test(k.kind + ': read in order (the default here), nothing is lost', async function() {
    var r = await stoppedThenContinued('gap_ordered');
    assert.equal(r.missing, 0, 'every source row reached the copy');
    assert.match(r.sql, /ORDER BY .created_at.$/);
    assert.equal(Number((await one('SELECT COUNT(*) AS n FROM gap_ordered')).n), ROWS);
  });
});
