// notify's `database` sender: one call → one row, on each real database
// (Postgres, MySQL, SQL Server — PG_*, MYSQL_*, MSSQL_*; skipped when unset).
// Run as a workflow runs it: the line's connection id resolved by a host
// resolver, then runAction. Each kind makes its own table, written only
// through the sender, read back with plain SQL.
var assert = require('node:assert');
var actions = require('../../index');
var drivers = require('../../lib/drivers/db');
var dbs = require('../helpers/databases');
var sender = actions.builtins.notifyDatabase;

var DB = 'xeplr_actions_test';
var CALL = { awb: 'AWB-77', current_status: 'DELIVERED', scans: [{ at: '2026-12-20T10:00:00Z', where: 'Pune' }], weight: '1.5', customer: { tags: ['vip'] } };

var KINDS = [
  { kind: 'pg', dbType: 'postgres', table: 'notify_db_events', ddl: 'CREATE TABLE notify_db_events (id SERIAL PRIMARY KEY, awb TEXT, status TEXT, event_at TIMESTAMPTZ, city TEXT, weight NUMERIC(6,2), tags TEXT, received_at TIMESTAMPTZ)' },
  { kind: 'mysql', dbType: 'mysql', table: 'notify_db_events', ddl: 'CREATE TABLE notify_db_events (id INT AUTO_INCREMENT PRIMARY KEY, awb VARCHAR(40), status VARCHAR(40), event_at DATETIME, city VARCHAR(40), weight DECIMAL(6,2), tags VARCHAR(200), received_at DATETIME)' },
  { kind: 'mssql', dbType: 'mssql', table: 'dbo.notify_db_events', ddl: 'CREATE TABLE dbo.notify_db_events (id INT IDENTITY PRIMARY KEY, awb NVARCHAR(40), status NVARCHAR(40), event_at DATETIME2, city NVARCHAR(40), weight DECIMAL(6,2), tags NVARCHAR(200), received_at DATETIME2)' }
];

// MySQL hands a DATETIME back as text with no zone (dateStrings): it is UTC, as written.
function utc(v) { return typeof v === 'string' && !/[zZ]|[+-]\d\d:?\d\d$/.test(v) ? new Date(v.replace(' ', 'T') + 'Z') : new Date(v); }

var MAP = [
  { column: 'awb', from: 'awb' }, { column: 'status', from: 'current_status' }, { column: 'event_at', from: 'scans.0.at' },
  { column: 'city', from: 'scans.0.where' }, { column: 'weight', from: 'weight' }, { column: 'tags', from: 'customer.tags' },
  { column: 'received_at', from: '$received' }
];

actions.register(actions.builtins.notify);
actions.register(sender);

KINDS.forEach(function(k) {
  var test = dbs.testWith(k.kind);
  var driver = drivers.getDriver(k.dbType);
  var conn = dbs.config(k.kind, DB);
  var pool;

  async function read() {
    return (await driver.query(pool, 'SELECT awb, status, city, weight, tags, event_at, received_at FROM ' + k.table + ' ORDER BY id', [])).rows;
  }
  async function run(lines, data, mt) {
    var input = await actions.resolveConnections({ data: data || CALL, lines: lines, mt: mt }, function(id) {
      return id === 'shipping-db' ? { dbType: k.dbType, connection: conn } : null;
    }, 'Step notify');
    return actions.runAction({ name: 'notify', input: input, system: {} });
  }

  test.before(async function() {
    await dbs.ensureDatabase(k.kind, DB);
    pool = await driver.connect(conn);
    await driver.query(pool, k.kind === 'mssql' ? "IF OBJECT_ID('dbo.notify_db_events') IS NOT NULL DROP TABLE dbo.notify_db_events" : 'DROP TABLE IF EXISTS notify_db_events', []);
    await driver.query(pool, k.ddl, []);
  });
  test.after(async function() {
    if (!pool) return;
    await driver.query(pool, k.kind === 'mssql' ? 'DROP TABLE dbo.notify_db_events' : 'DROP TABLE notify_db_events', []);
    await driver.close(pool);
  });

  test(k.kind + ': each call adds a row, every value written by the column\'s own type', async function() {
    var r = await run([{ label: 'Keep', sender: 'database', connectionInfoId: 'shipping-db', table: k.table, columns: MAP }]);
    assert.equal(r.status, 'success', r.error && r.error.message);
    assert.deepEqual(r.output.lines[0].output, { action: 'added', table: k.table, rows: 1 });
    assert.equal(r.output.lines[0].channel, k.table + ' (added)');
    var rows = await read();
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0].awb, rows[0].status, rows[0].city, Number(rows[0].weight), rows[0].tags], ['AWB-77', 'DELIVERED', 'Pune', 1.5, '["vip"]']);
    assert.equal(utc(rows[0].event_at).toISOString(), '2026-12-20T10:00:00.000Z', 'a date written as a date');
    assert.ok(Math.abs(utc(rows[0].received_at).getTime() - Date.now()) < 120000, 'the time the call came');
    assert.ok(!JSON.stringify(r.output).includes(String(conn.password || 'no-password-set')), 'no login in what the run keeps');
  });

  test(k.kind + ': a column takes an id the call\'s address carried (mtId1)', async function() {
    var before = (await read()).length;
    var r = await run([{ label: 'Keep', sender: 'database', connectionInfoId: 'shipping-db', table: k.table, columns: [{ column: 'awb', from: 'awb' }, { column: 'city', from: 'mtId1' }] }], CALL, { mtId1: 'acme' });
    assert.equal(r.status, 'success', r.error && r.error.message);
    var rows = await read();
    assert.deepEqual([rows.length, rows[rows.length - 1].city], [before + 1, 'acme']);
    await driver.query(pool, 'DELETE FROM ' + k.table + " WHERE city = 'acme'", []);
  });

  test(k.kind + ': a column takes words with {{values}}: joined, fixed, or one value keeping its type', async function() {
    var before = (await read()).length;
    var r = await run([{ label: 'Keep', sender: 'database', connectionInfoId: 'shipping-db', table: k.table, columns: [
      { column: 'awb', value: 'CheckOutDrop' },
      { column: 'status', value: '{{current_status}} at {{scans.0.where}} for {{mtId1}} {{nope}}' },
      { column: 'weight', value: '{{weight}}' },
      { column: 'city', value: '' }
    ] }], CALL, { mtId1: 'acme' });
    assert.equal(r.status, 'success', r.error && r.error.message);
    var rows = await read();
    var last = rows[rows.length - 1];
    assert.deepEqual([rows.length, last.awb, last.status, Number(last.weight), last.city], [before + 1, 'CheckOutDrop', 'DELIVERED at Pune for acme ', 1.5, null]);
    r = await run([{ label: 'Key', sender: 'database', connectionInfoId: 'shipping-db', table: k.table, each: 'update', key: 'awb', columns: [{ column: 'awb', value: 'x-{{$newId}}' }] }]);
    assert.equal(r.output.lines[0].code, 'DB_KEY_NEW_ID', 'a new id in the key\'s words is refused too');
    await driver.query(pool, 'DELETE FROM ' + k.table + " WHERE awb = 'CheckOutDrop'", []);
  });

  test(k.kind + ': a row for each item of a list, in one statement; a named new id the same across a call\'s lines', async function() {
    var before = (await read()).length;
    var order = { order_id: 'ORD-1', lines: [{ sku: 'A-1', qty: 2 }, { sku: 'B-2', qty: 1 }] };
    var orderLine = { label: 'Order', sender: 'database', connectionInfoId: 'shipping-db', table: k.table, columns: [{ column: 'awb', value: '{{$newId.order}}' }, { column: 'status', value: 'order {{order_id}}' }] };
    var itemsLine = { label: 'Items', sender: 'database', connectionInfoId: 'shipping-db', table: k.table, items: 'lines', columns: [
      { column: 'awb', value: '{{$newId.order}}' }, { column: 'status', value: '{{$newId}}' }, { column: 'city', value: '{{item.sku}}' }, { column: 'weight', value: '{{item.qty}}' }
    ] };
    var r = await run([orderLine, itemsLine], order);
    assert.equal(r.status, 'success', r.error && r.error.message);
    assert.deepEqual([r.output.lines[1].channel, r.output.lines[1].output.rows], [k.table + ' (2 added)', 2]);
    var rows = (await read()).slice(before);
    assert.equal(rows.length, 3);
    assert.match(rows[0].awb, /^[0-9a-f]{24}$/);
    assert.deepEqual(rows.map(function(x) { return x.awb; }), [rows[0].awb, rows[0].awb, rows[0].awb], 'the order\'s id on every item');
    assert.deepEqual(rows.slice(1).map(function(x) { return [x.city, Number(x.weight)]; }), [['A-1', 2], ['B-2', 1]]);
    assert.notEqual(rows[1].status, rows[2].status, 'a plain new id is new in each row');
    var again = await run([orderLine], order);
    assert.notEqual((await read()).pop().awb, rows[0].awb, 'the next call, a new named id');

    // Whole or nothing: one item the column cannot hold → no row of the list.
    var count = (await read()).length;
    r = await run([itemsLine], { lines: [{ sku: 'C-3', qty: 1 }, { sku: 'D-4', qty: 123456789 }] });
    assert.equal(r.status, 'failed');
    assert.equal((await read()).length, count, 'no item written');
    // No list: nothing written, said so. Not a list, or update: refused.
    r = await run([itemsLine], { order_id: 'ORD-2' });
    assert.deepEqual([r.status, r.output.lines[0].channel, r.output.lines[0].output.rows], ['success', k.table + ' (no items in lines)', 0]);
    r = await run([itemsLine], { lines: 'A-1' });
    assert.equal(r.output.lines[0].code, 'DB_ITEMS_NOT_LIST');
    r = await run([Object.assign({}, itemsLine, { each: 'update', key: 'city' })], order);
    assert.equal(r.output.lines[0].code, 'DB_ITEMS_UPDATE');
    assert.ok(again.status === 'success');
    await driver.query(pool, 'DELETE FROM ' + k.table + " WHERE status LIKE 'order %' OR city IN ('A-1', 'B-2')", []);
  });

  test(k.kind + ': a form\'s choices: the connection\'s tables, then a table\'s columns in order', async function() {
    var target = { dbType: k.dbType, connection: conn };
    var tables = await sender.tablesOf(target);
    var listed = k.table.replace(/^dbo\./, '');   // SQL Server names its default schema's tables alone
    assert.ok(tables.indexOf(listed) !== -1, listed + ' among ' + tables.join(', '));
    assert.ok(!tables.some(function(t) { return /^__xeplr/.test(t); }), 'our own bookkeeping tables are not offered');
    var cols = await sender.columnsIn(target, k.table);
    assert.deepEqual(cols.map(function(c) { return c.name; }), ['id', 'awb', 'status', 'event_at', 'city', 'weight', 'tags', 'received_at']);
    assert.ok(cols.every(function(c) { return typeof c.type === 'string' && c.type; }), 'each with its type');
    assert.deepEqual(await sender.columnsIn(target, 'nobody_here'), [], 'no such table: none');
    var stopped = new AbortController();
    stopped.abort();
    await assert.rejects(sender.tablesOf(target, { signal: stopped.signal }), { code: 'QUERY_STOPPED' }, 'a person already gone: nothing asked');
    await assert.rejects(sender.columnsIn(target, k.table, { signal: stopped.signal }), { code: 'QUERY_STOPPED' });
    await assert.rejects(sender.tablesOf({ dbType: k.dbType }), { code: 'DB_NO_CONNECTION' });
  });

  test(k.kind + ': update by key: the same awb updates its row; a new one is added', async function() {
    var line = { sender: 'database', connectionInfoId: 'shipping-db', table: k.table, each: 'update', key: 'AWB', columns: [{ column: 'awb', from: 'awb' }, { column: 'status', from: 'current_status' }] };
    var r = await run([line], { awb: 'AWB-77', current_status: 'RTO' });
    assert.equal(r.status, 'success', r.error && r.error.message);
    assert.equal(r.output.lines[0].output.action, 'updated');
    r = await run([line], { awb: 'AWB-90', current_status: 'BOOKED' });
    assert.equal(r.output.lines[0].output.action, 'added');
    var only = await run([Object.assign({}, line, { columns: [{ column: 'awb', from: 'awb' }] })], { awb: 'AWB-90' });
    assert.equal(only.output.lines[0].output.action, 'updated', 'only the key: the row is there, nothing to change');
    only = await run([Object.assign({}, line, { columns: [{ column: 'awb', from: 'awb' }] })], { awb: 'AWB-91' });
    assert.equal(only.output.lines[0].output.action, 'added');
    var rows = await read();
    assert.deepEqual(rows.map(function(x) { return x.awb + ' ' + x.status; }), ['AWB-77 RTO', 'AWB-90 BOOKED', 'AWB-91 null']);
  });

  test(k.kind + ': a new unique id for a text key the table does not make itself — fits a 25-character (Prisma) id, on adding only, never on an update; too long refused by column', async function() {
    var people = k.kind === 'mssql' ? 'dbo.notify_db_people' : 'notify_db_people';
    var text = k.kind === 'pg' ? 'TEXT' : k.kind === 'mysql' ? 'VARCHAR(40)' : 'NVARCHAR(40)';
    var idType = k.kind === 'mssql' ? 'NVARCHAR(25)' : 'VARCHAR(25)';
    var short = k.kind === 'mssql' ? 'NVARCHAR(5)' : 'VARCHAR(5)';
    var drop = k.kind === 'mssql' ? "IF OBJECT_ID('dbo.notify_db_people') IS NOT NULL DROP TABLE dbo.notify_db_people" : 'DROP TABLE IF EXISTS notify_db_people';
    await driver.query(pool, drop, []);
    await driver.query(pool, 'CREATE TABLE ' + people + ' (id ' + idType + ' NOT NULL PRIMARY KEY, phone ' + text + ', name ' + text + ', city ' + short + ')', []);
    try {
      var line = { sender: 'database', connectionInfoId: 'shipping-db', table: people, each: 'update', key: 'phone',
        columns: [{ column: 'id', from: '$newId' }, { column: 'phone', from: 'phone' }, { column: 'name', from: 'name' }] };
      var r = await run([line], { phone: '+91 900', name: 'Asha' });
      assert.equal(r.status, 'success', r.error && r.error.message);
      assert.equal(r.output.lines[0].output.action, 'added');
      var first = (await driver.query(pool, 'SELECT id, name FROM ' + people, [])).rows;
      assert.equal(first.length, 1);
      assert.match(first[0].id, /^[0-9a-f]{24}$/, '@xeplr/utils generateId: 24 characters, fits varchar(25)');
      r = await run([line], { phone: '+91 900', name: 'Asha K' });
      assert.equal(r.output.lines[0].output.action, 'updated');
      var after = (await driver.query(pool, 'SELECT id, name FROM ' + people, [])).rows;
      assert.deepEqual([after.length, after[0].id, after[0].name], [1, first[0].id, 'Asha K'], 'the row keeps its id');
      r = await run([Object.assign({}, line, { each: 'add' })], { phone: '+91 901', name: 'Ravi' });
      assert.equal(r.status, 'success', r.error && r.error.message);
      var ids = (await driver.query(pool, 'SELECT id FROM ' + people, [])).rows.map(function(x) { return x.id; });
      assert.equal(new Set(ids).size, 2, 'each added row its own id');

      r = await run([Object.assign({}, line, { columns: line.columns.concat([{ column: 'city', from: 'city' }]) })], { phone: '+91 903', name: 'Meera', city: 'Bengaluru' });
      assert.equal(r.output.lines[0].code, 'DB_TOO_LONG', JSON.stringify(r.output.lines[0]));
      assert.match(r.output.lines[0].error, /The value for "city" is 9 characters: the column holds at most 5/);
      await driver.query(pool, drop, []);
      await driver.query(pool, 'CREATE TABLE ' + people + ' (id ' + (k.kind === 'mssql' ? 'NVARCHAR(10)' : 'VARCHAR(10)') + ' NOT NULL PRIMARY KEY, phone ' + text + ', name ' + text + ')', []);
      r = await run([line], { phone: '+91 904', name: 'Kiran' });
      assert.equal(r.output.lines[0].code, 'DB_NEW_ID_SHORT', JSON.stringify(r.output.lines[0]));
      assert.match(r.output.lines[0].error, /The column "id" holds at most 10 characters: a new unique id is 24/);
      r = await run([Object.assign({}, line, { key: 'id' })], { phone: '+91 902' });
      assert.equal(r.output.lines[0].code, 'DB_KEY_NEW_ID', JSON.stringify(r.output.lines[0]));
      assert.match(r.output.lines[0].error, /The key column "id" cannot take a new id/);
      r = await run([{ sender: 'database', connectionInfoId: 'shipping-db', table: k.table, columns: [{ column: 'id', from: '$newId' }, { column: 'awb', from: 'awb' }] }], { awb: 'AWB-NUM' });
      assert.equal(r.output.lines[0].code, 'DB_NEW_ID_TYPE', JSON.stringify(r.output.lines[0]));
      assert.match(r.output.lines[0].error, /The column "id" holds numbers: a new unique id is text/);
    } finally {
      await driver.query(pool, drop, []);
    }
  });

  test(k.kind + ': each refusal says what is wrong, and nothing is written', async function() {
    var before = (await read()).length;
    var base = { sender: 'database', connectionInfoId: 'shipping-db', table: k.table, columns: MAP };
    var r = await run([
      Object.assign({}, base, { label: 'No connection', connectionInfoId: undefined }),
      Object.assign({}, base, { label: 'No table', table: ' ' }),
      Object.assign({}, base, { label: 'Not a table', table: 'nobody_here' }),
      Object.assign({}, base, { label: 'Not a column', columns: [{ column: 'colour', from: 'awb' }] }),
      Object.assign({}, base, { label: 'No columns', columns: [] }),
      Object.assign({}, base, { label: 'No column name', columns: [{ column: '', from: 'awb' }] }),
      Object.assign({}, base, { label: 'Twice', columns: [{ column: 'awb', from: 'awb' }, { column: 'AWB', from: 'awb' }] }),
      Object.assign({}, base, { label: 'Odd each', each: 'merge' }),
      Object.assign({}, base, { label: 'No key', each: 'update' }),
      Object.assign({}, base, { label: 'Key not mapped', each: 'update', key: 'id' }),
      Object.assign({}, base, { label: 'Key blank', each: 'update', key: 'awb', columns: [{ column: 'awb', from: 'missing.path' }, { column: 'status', from: 'current_status' }] })
    ]);
    assert.equal(r.status, 'failed');
    var said = {};
    r.output.lines.forEach(function(l) { said[l.label] = l.code + ': ' + l.error; });
    assert.equal(said['No connection'], 'DB_NO_CONNECTION: Choose the database connection to write to.');
    assert.equal(said['No table'], 'DB_NO_TABLE: Choose the table to write to.');
    assert.equal(said['Not a table'], 'DB_NO_TABLE: There is no table "nobody_here" in that database.');
    assert.equal(said['Not a column'], 'DB_NO_COLUMN: The table "' + k.table + '" has no column "colour".');
    assert.equal(said['No columns'], 'DB_NO_COLUMNS: Say which value of the call goes in which column.');
    assert.equal(said['No column name'], 'DB_NO_COLUMNS: A value (awb) has no column to go in.');
    assert.equal(said.Twice, 'DB_NO_COLUMNS: The column "AWB" is given twice.');
    assert.match(said['Odd each'], /^DB_EACH_INVALID: "merge" is not what a call does/);
    assert.equal(said['No key'], 'DB_NO_KEY: Choose the key column: the row with the same value is updated.');
    assert.equal(said['Key not mapped'], 'DB_NO_KEY: The key column "id" needs a value from the call: add it to the columns.');
    assert.equal(said['Key blank'], 'DB_KEY_BLANK: The key column "awb" was blank in this call (missing.path).');
    assert.equal((await read()).length, before);
  });
});

// Stopping reaches the database: an UPDATE waiting on a locked row is
// cancelled there (gone from pg_stat_activity), not only on our side.
dbs.testWith('pg')('pg: a stopped run stops its write in the database', async function() {
  var pg = drivers.getDriver('postgres');
  var conn = dbs.config('pg', DB);
  var admin = await pg.connect(conn);
  var holder = new (require('pg').Client)(conn);
  await holder.connect();
  try {
    await pg.query(admin, 'DROP TABLE IF EXISTS notify_db_lock', []);
    await pg.query(admin, 'CREATE TABLE notify_db_lock (awb TEXT, status TEXT)', []);
    await pg.query(admin, "INSERT INTO notify_db_lock VALUES ('AWB-1', 'BOOKED')", []);
    await holder.query('BEGIN');
    await holder.query("SELECT * FROM notify_db_lock WHERE awb = 'AWB-1' FOR UPDATE");
    var stop = new AbortController();
    var input = await actions.resolveConnections({ data: { awb: 'AWB-1', s: 'RTO' }, lines: [{ sender: 'database', connectionInfoId: 'db', table: 'notify_db_lock', each: 'update', key: 'awb',
      columns: [{ column: 'awb', from: 'awb' }, { column: 'status', from: 's' }] }] }, function() { return { dbType: 'postgres', connection: conn }; }, 'Step notify');
    var running = actions.runAction({ name: 'notify', input: input, system: { signal: stop.signal } });
    var waiting = [];
    for (var i = 0; i < 50 && !waiting.length; i++) {
      await new Promise(function(r) { setTimeout(r, 100); });
      waiting = (await pg.query(admin, "SELECT pid FROM pg_stat_activity WHERE state = 'active' AND query LIKE 'UPDATE \"notify_db_lock\"%'", [])).rows;
    }
    assert.equal(waiting.length, 1, 'the UPDATE is waiting on the lock in the database');
    stop.abort();
    var r = await running;
    assert.equal(r.status, 'failed');
    var left = [];
    for (var j = 0; j < 30; j++) {
      left = (await pg.query(admin, "SELECT pid FROM pg_stat_activity WHERE state = 'active' AND query LIKE 'UPDATE \"notify_db_lock\"%'", [])).rows;
      if (!left.length) break;
      await new Promise(function(r2) { setTimeout(r2, 100); });
    }
    assert.equal(left.length, 0, 'the database stopped the UPDATE');
  } finally {
    await holder.query('ROLLBACK').catch(function() {});
    await holder.end();
    await pg.query(admin, 'DROP TABLE IF EXISTS notify_db_lock', []);
    await pg.close(admin);
  }
});

require('node:test')('words with {{values}}: one alone keeps its type, joined as text, $received and $newId inside', async function() {
  var m = await import('@xeplr/ui-factory/model');
  var now = new Date('2026-12-20T08:00:00Z');
  assert.equal(sender.wordsValue(m, ' {{weight}} ', CALL, now), 1.5);
  assert.equal(sender.wordsValue(m, '{{$received}}', CALL, now), now);
  assert.equal(sender.wordsValue(m, 'at {{$received}}', CALL, now), 'at 2026-12-20T08:00:00.000Z');
  assert.match(sender.wordsValue(m, 'cust-{{$newId}}', CALL, now), /^cust-[0-9a-f]{24}$/);
  assert.equal(sender.wordsValue(m, '{{nope}}', CALL, now), null);
  assert.equal(sender.wordsValue(m, '{{nope}}{{nope}}', CALL, now), null);
  assert.equal(sender.wordsValue(m, '{{customer}}', CALL, now), '{"tags":["vip"]}');
  assert.deepEqual(sender.newIdsOf(sender.mappingOf([{ column: 'id', value: 'c-{{$newId}}' }, { column: 'n', value: 'x' }])), ['id']);
  // A named id: one per call (the shared map), made on first use.
  var named = {};
  var a = sender.wordsValue(m, '{{$newId.customer}}', CALL, now, named);
  assert.equal(sender.wordsValue(m, 'c-{{$newId.customer}}', CALL, now, named), 'c-' + a);
  assert.notEqual(sender.wordsValue(m, '{{$newId.order}}', CALL, now, named), a);
  assert.deepEqual(Object.keys(named), ['customer', 'order']);
  assert.match(sender.wordsValue(m, '{{$newId.customer}}', CALL, now), /^[0-9a-f]{24}$/, 'no map given: one of its own');
  assert.deepEqual(sender.newIdsOf(sender.mappingOf([{ column: 'id', from: '$newId.customer' }, { column: 'c', value: '{{$newId.x}}' }])), ['id', 'c']);
  assert.equal(sender.isNewId('$newId.bad name'), false);
});

require('node:test')('a row for each item: {{item.…}} beside the call, none when no list, at most 1000 rows / 2000 values', async function() {
  var m = await import('@xeplr/ui-factory/model');
  var map = sender.mappingOf([{ column: 'a', value: '{{awb}}' }, { column: 'b', value: '{{item}}' }]);
  assert.deepEqual(sender.rowsOf(m, map, { awb: 'X', tags: ['p', 'q'] }, null, 'tags'), [{ a: 'X', b: 'p' }, { a: 'X', b: 'q' }]);
  assert.deepEqual(sender.rowsOf(m, map, { awb: 'X', tags: [] }, null, 'tags'), []);
  assert.deepEqual(sender.rowsOf(m, map, { awb: 'X' }, null, ''), [{ a: 'X', b: null }]);
  var many = { list: new Array(1001).fill(1) };
  assert.throws(function() { sender.rowsOf(m, map, many, null, 'list'); }, function(e) { return e.code === 'DB_ITEMS_TOO_MANY' && /at most 1000 rows of 2 columns/.test(e.message); });
  var wide = sender.mappingOf([1, 2, 3].map(function(n) { return { column: 'c' + n, value: '{{item}}' }; }));
  assert.throws(function() { sender.rowsOf(m, wide, { list: new Array(700).fill(1) }, null, 'list'); }, /at most 666 rows of 3 columns/);
});

require('node:test')('the row a call becomes: values by path, $received, $newId, missing = null, lists and objects as JSON', async function() {
  var m = await import('@xeplr/ui-factory/model');
  var now = new Date('2026-12-20T08:00:00Z');
  assert.deepEqual(sender.rowOf(m, sender.mappingOf([
    { column: 'a', from: 'awb' }, { column: 'b', from: 'scans.0.where' }, { column: 'c', from: '$received' },
    { column: 'd', from: 'nope' }, { column: 'e', from: 'customer' }, { column: 'f', from: '' }, { column: '', from: '' }
  ]), CALL, now), { a: 'AWB-77', b: 'Pune', c: now, d: null, e: '{"tags":["vip"]}', f: null });
  var wa = actions.senders().find(function(s) { return s.name === 'database'; });
  assert.deepEqual([wa.label, wa.designOptional, wa.inputSchema.map(function(f) { return f.name; })], ['Save to a database', true, ['connectionInfoId', 'table', 'each', 'key', 'columns', 'items']]);
});
