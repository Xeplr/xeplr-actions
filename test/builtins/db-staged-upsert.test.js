// A STAGED UPSERT on the server databases (Postgres, MySQL, SQL Server —
// PG_*, MYSQL_*, MSSQL_*; skipped when unset), and the versions plug-in point
// (uploader/versions.js) on each.
//
// Staged, an upsert's rows collect in the staging table and ONE statement at
// the end upserts them: a stopped load leaves the target exactly as it was. A
// key staged twice counts once. A plug-in registered with setVersioning is
// called inside that transaction BEFORE the target changes (it sees the old
// values), after the commit, and for a rollback; its wants() makes a load
// staged.
var assert = require('node:assert');
var nodeTest = require('node:test');
var runAction = require('../../lib/runner').runAction;
var dbMove = require('../../lib/builtins/db/move');
var drivers = require('../../lib/drivers/db');
var uploader = require('../../lib/uploader');
var versions = require('../../lib/uploader/versions');
var dbs = require('../helpers/databases');

var DB = 'xeplr_actions_test';

nodeTest('which run a write belongs to', function() {
  assert.deepEqual(versions.runOf({ runId: 'r1', occurrenceId: 'o1' }), { kind: 'workflow', id: 'r1' });
  assert.deepEqual(versions.runOf({ occurrenceId: 'o1' }), { kind: 'job', id: 'o1' });
  assert.equal(versions.runOf({}), null);
  assert.equal(versions.runOf(), null);
});

nodeTest('a plug-in must have every hook; none is no plug-in', async function() {
  assert.throws(function() { versions.setVersioning({ wants: function() {} }); }, /needs a prepare\(\) function/);
  versions.setVersioning(null);
  assert.equal(versions.versioning(), null);
  assert.equal(await versions.wanted({ targetTable: 't' }), false);
  var noisy = { wants: function() { throw new Error('licence server down'); }, prepare: noop, beforeMerge: noop, afterMerge: noop, rollback: noop };
  versions.setVersioning(noisy);
  assert.equal(await versions.wanted({ targetTable: 't' }), false, 'a plug-in that fails keeps nothing, and the load goes on');
  versions.setVersioning(null);
});
function noop() {}

var KINDS = [
  { kind: 'pg', dbType: 'postgres', text: 'TEXT' },
  { kind: 'mysql', dbType: 'mysql', text: 'VARCHAR(40)' },
  { kind: 'mssql', dbType: 'mssql', text: 'NVARCHAR(40)' }
];

KINDS.forEach(function(k) {
  var test = dbs.testWith(k.kind);
  var driver = drivers.getDriver(k.dbType);
  var conn = dbs.config(k.kind, DB);
  var pool;

  function drop(name) {
    return driver.query(pool, k.kind === 'mssql' ? "IF OBJECT_ID('" + name + "') IS NOT NULL DROP TABLE " + name : 'DROP TABLE IF EXISTS ' + name, []);
  }
  async function rows(sql) { return (await driver.query(pool, sql, [])).rows; }
  async function n(sql) { return Number((await rows(sql))[0].n); }
  function move(target, extra) {
    return Object.assign({ sourceDbType: k.dbType, sourceConnection: conn, mode: 'table', table: 'su_src',
      targetDbType: k.dbType, targetConnection: conn, targetTable: target, writeMode: 'upsert', primaryKeys: ['id'],
      batchSize: 200 }, extra || {});
  }
  // ids 0..999 'old', in the copy before the staged load.
  async function fillSource(fromId, toId, v, dupes) {
    await drop('su_src');
    await driver.query(pool, 'CREATE TABLE su_src (id INT, v ' + k.text + ')', []);
    var values = [];
    for (var id = fromId; id < toId; id++) values.push('(' + id + ", '" + v + "')");
    // The same key twice in one load: it counts once.
    for (var d = 0; d < (dupes || 0); d++) values.push('(' + (fromId + d) + ", '" + v + "')");
    for (var i = 0; i < values.length; i += 500) {
      await driver.query(pool, 'INSERT INTO su_src (id, v) VALUES ' + values.slice(i, i + 500).join(', '), []);
    }
  }

  test.before(async function() {
    await dbs.ensureDatabase(k.kind, DB);
    pool = await driver.connect(conn);
  });
  test.after(async function() {
    versions.setVersioning(null);
    if (!pool) return;
    for (var t of ['su_src', 'su_copy', 'su_stop', 'su_kept', 'su_kept_seen']) await drop(t);
    await driver.close(pool);
  });

  test(k.kind + ': a staged upsert updates matches and adds the rest, once per key, in one step', async function() {
    await drop('su_copy');
    await fillSource(0, 1000, 'old');
    var first = await runAction({ action: dbMove, system: {}, input: move('su_copy', { movementId: 'su_m1' }) });
    assert.equal(first.status, 'success', first.error && first.error.message);
    await fillSource(500, 1500, 'new', 20);
    var logs = [];
    var out = await runAction({ action: dbMove, system: { log: function(m) { logs.push(m); } },
      input: move('su_copy', { movementId: 'su_m2', staged: true }) });
    assert.equal(out.status, 'success', out.error && out.error.message);
    assert.equal(await n('SELECT COUNT(*) AS n FROM su_copy'), 1500, 'a key staged twice counted once');
    assert.equal(await n("SELECT COUNT(*) AS n FROM su_copy WHERE v = 'new' AND __xeplr_movement_id__ = 'su_m2'"), 1000);
    assert.equal(await n("SELECT COUNT(*) AS n FROM su_copy WHERE v = 'old' AND id < 500"), 500, 'rows the load did not have are left alone');
    assert.ok(logs.some(function(l) { return /moved into the table in one step/.test(l); }), logs.join('\n'));
    assert.equal(await n("SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_name = 'su_copy__xeplr_staging'"), 0);
  });

  test(k.kind + ': a staged upsert that is stopped leaves the target exactly as it was', async function() {
    await drop('su_stop');
    await fillSource(0, 300, 'old');
    await runAction({ action: dbMove, system: {}, input: move('su_stop', { movementId: 'su_s1' }) });
    await fillSource(0, 6000, 'new');
    var ctl = new AbortController();
    var reads = 0;
    var out = await runAction({ action: dbMove,
      system: { signal: ctl.signal, onProgress: function() { reads++; if (reads === 2) ctl.abort(); } },
      input: move('su_stop', { movementId: 'su_s2', staged: true, batchSize: 100, concurrency: 1 }) });
    assert.equal(out.error && out.error.code, 'STOPPED', JSON.stringify(out.error));
    assert.equal(await n('SELECT COUNT(*) AS n FROM su_stop'), 300);
    assert.equal(await n("SELECT COUNT(*) AS n FROM su_stop WHERE v = 'new'"), 0, 'nothing of the stopped load landed');
  });

  test(k.kind + ': the versions plug-in sees the old rows inside the move, after it, and on rollback', async function(t) {
    t.after(function() { versions.setVersioning(null); });
    await drop('su_kept');
    await drop('su_kept_seen');
    await fillSource(0, 100, 'old');
    await runAction({ action: dbMove, system: {}, input: move('su_kept', { movementId: 'su_k1' }) });
    var calls = [];
    versions.setVersioning({
      wants: function(ctx) { calls.push('wants:' + ctx.targetTable + ':' + ctx.primaryKeys.join(',')); return ctx.targetTable === 'su_kept'; },
      prepare: async function(ctx) {
        calls.push('prepare:' + ctx.dialect.name);
        await ctx.query('CREATE TABLE su_kept_seen (id INT, v ' + k.text + ', mv ' + k.text + ')');
      },
      beforeMerge: async function(ctx) {
        var q = ctx.dialect.quoteIdent;
        // The rows about to be overwritten, still with their old values.
        var copied = await ctx.run('INSERT INTO su_kept_seen (id, v, mv) SELECT t.id, t.v, t.' + q('__xeplr_movement_id__') + ' FROM ' + q(ctx.targetTable) + ' t WHERE EXISTS (SELECT 1 FROM ' +
          q(ctx.stagingTable) + ' s WHERE s.id = t.id)');
        var staged = await ctx.rows('SELECT COUNT(*) AS n FROM ' + q(ctx.stagingTable));
        calls.push('before:' + copied + ':' + Number(staged[0].n) + ':' + ctx.movementId);
      },
      afterMerge: async function(ctx) {
        var landed = await ctx.query("SELECT COUNT(*) AS n FROM su_kept WHERE v = 'new'");
        calls.push('after:' + Number(landed[0].n));
      },
      rollback: async function(ctx) {
        if (ctx.movementId !== 'su_k2') return null;
        var restored = await ctx.dialect.transaction(ctx.pool, async function(run, read) {
          await run('DELETE FROM su_kept WHERE ' + ctx.dialect.quoteIdent('__xeplr_movement_id__') + ' = ' + ctx.dialect.placeholder(0), ['su_k2']);
          var back = await run('INSERT INTO su_kept (id, v, ' + ctx.dialect.quoteIdent('__xeplr_movement_id__') + ') SELECT id, v, mv FROM su_kept_seen');
          return { restored: back, left: Number((await read('SELECT COUNT(*) AS n FROM su_kept'))[0].n) };
        });
        calls.push('rollback:' + restored.restored);
        return restored;
      }
    });
    await fillSource(50, 150, 'new');
    var out = await runAction({ action: dbMove, system: {}, input: move('su_kept', { movementId: 'su_k2' }) });
    assert.equal(out.status, 'success', out.error && out.error.message);
    assert.deepEqual(calls, ['wants:su_kept:id', 'prepare:' + k.dbType, 'before:50:100:su_k2', 'after:100'],
      'wants made it staged (not asked for); before saw the 50 matches still old; after saw them landed');
    assert.equal(await n("SELECT COUNT(*) AS n FROM su_kept_seen WHERE v = 'old'"), 50);
    assert.equal(out.output.versioned, true, 'the load says it was kept, for the screens');

    var undone = await uploader.rollback({ driver: driver, connection: pool, targetTable: 'su_kept', movementId: 'su_k2' });
    assert.deepEqual(undone, { restored: 50, left: 100 });
    assert.equal(await n("SELECT COUNT(*) AS n FROM su_kept WHERE v = 'old'"), 100, 'put back as it was');
    assert.equal(calls[calls.length - 1], 'rollback:50');

    // A movement the plug-in kept nothing for: the ordinary rollback decides.
    var plain = await uploader.rollback({ driver: driver, connection: pool, targetTable: 'su_kept', movementId: 'su_k1' });
    assert.equal(plain.mainDeleted, 100, 'deleted by its stamp, as before');
  });

  test(k.kind + ': a Replace the plug-in keeps is not emptied first: it sees every old row inside the move', async function(t) {
    t.after(function() { versions.setVersioning(null); });
    await drop('su_rep');
    await fillSource(0, 40, 'old');
    await runAction({ action: dbMove, system: {}, input: move('su_rep', { movementId: 'su_r1', writeMode: 'append', primaryKeys: [] }) });
    var seen = [];
    versions.setVersioning({
      wants: function(ctx) { seen.push('wants:' + ctx.mode); return true; },
      prepare: async function() {},
      beforeMerge: async function(ctx) {
        var old = await ctx.rows("SELECT COUNT(*) AS n FROM su_rep WHERE v = 'old'");
        seen.push('before:' + ctx.replaceAll + ':' + Number(old[0].n));
      },
      afterMerge: async function() {},
      rollback: async function() { return null; }
    });
    await fillSource(0, 5, 'new');
    var out = await runAction({ action: dbMove, system: {}, input: move('su_rep', { movementId: 'su_r2', writeMode: 'replace', primaryKeys: [] }) });
    assert.equal(out.status, 'success', out.error && out.error.message);
    assert.equal(out.output.truncated, false, 'not emptied up front');
    assert.deepEqual(seen.slice(-1), ['before:true:40'], seen.join(' '));
    assert.equal(await n('SELECT COUNT(*) AS n FROM su_rep'), 5, 'replaced, in the one transaction');
    await drop('su_rep');
  });
});

// DuckDB: its own merge (duckdb.js mergeStaged), the plug-in on the same
// connection — a written file takes one writer.
nodeTest('duckdb: the versions plug-in sees the old rows inside the move, after it, and on rollback', async function(t) {
  var fs = require('fs'), os = require('os'), path = require('path');
  var duck = drivers.getDriver('duckdb');
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xeplr-versions-duck-'));
  var src = path.join(dir, 's.duckdb'), dst = path.join(dir, 'd.duckdb');
  t.after(function() { versions.setVersioning(null); fs.rmSync(dir, { recursive: true, force: true }); });
  async function sql(file, text) {
    var pool = await duck.connect({ file: file, access: 'rw' });
    try { return (await duck.query(pool, text, [])).rows; } finally { await duck.close(pool); }
  }
  function move(movementId) {
    return { sourceDbType: 'duckdb', sourceConnection: { file: src, access: 'ro' }, mode: 'table', table: 'orders',
      targetDbType: 'duckdb', targetConnection: { file: dst, access: 'rw' }, targetTable: 'orders_copy',
      writeMode: 'upsert', primaryKeys: ['id'], batchSize: 50, movementId: movementId };
  }
  await sql(src, "CREATE TABLE orders AS SELECT i::INTEGER AS id, 'old' AS v FROM range(100) r(i)");
  assert.equal((await runAction({ action: dbMove, system: {}, input: move('dk1') })).status, 'success');
  await sql(src, "DROP TABLE orders; CREATE TABLE orders AS SELECT (i + 50)::INTEGER AS id, 'new' AS v FROM range(100) r(i)");
  var calls = [];
  versions.setVersioning({
    wants: function() { return true; },
    prepare: async function(ctx) { await ctx.query('CREATE TABLE IF NOT EXISTS seen (id INTEGER, v VARCHAR, mv VARCHAR)'); calls.push('prepare'); },
    beforeMerge: async function(ctx) {
      var copied = await ctx.run('INSERT INTO seen SELECT t.id, t.v, t.__xeplr_movement_id__ FROM orders_copy t WHERE EXISTS (SELECT 1 FROM ' +
        ctx.dialect.quoteIdent(ctx.stagingTable) + ' s WHERE s.id = t.id)');
      calls.push('before:' + copied + ':' + (await ctx.rows('SELECT count(*) AS n FROM seen'))[0].n);
    },
    afterMerge: async function(ctx) { calls.push('after:' + (await ctx.query("SELECT count(*) AS n FROM orders_copy WHERE v = 'new'"))[0].n); },
    rollback: async function(ctx) {
      return ctx.dialect.transaction(ctx.pool, async function(run, read) {
        await run('DELETE FROM orders_copy WHERE __xeplr_movement_id__ = ' + ctx.dialect.placeholder(0), [ctx.movementId]);
        var back = await run('INSERT INTO orders_copy (id, v, __xeplr_movement_id__) SELECT id, v, mv FROM seen');
        return { restored: back, left: Number((await read('SELECT count(*) AS n FROM orders_copy'))[0].n) };
      });
    }
  });
  var out = await runAction({ action: dbMove, system: {}, input: move('dk2') });
  assert.equal(out.status, 'success', out.error && out.error.message);
  assert.deepEqual(calls, ['prepare', 'before:50:50', 'after:100']);
  var pool = await duck.connect({ file: dst, access: 'rw' });
  try {
    assert.deepEqual(await uploader.rollback({ driver: duck, connection: pool, targetTable: 'orders_copy', movementId: 'dk2' }), { restored: 50, left: 100 });
    assert.equal(Number((await duck.query(pool, "SELECT count(*) AS n FROM orders_copy WHERE v = 'old'", [])).rows[0].n), 100);
  } finally { await duck.close(pool); }
});
