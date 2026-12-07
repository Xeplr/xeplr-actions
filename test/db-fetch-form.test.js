// db-fetch's form: what to read is a choice of two, a table is picked from
// the database, and each choice asks only its own fields.
// Run: node --test test/db-fetch-form.test.js
var test = require('node:test');
var assert = require('node:assert');
var fetchAction = require('../lib/builtins/db/fetch');
var { runAction } = require('../index');

function field(name) { return fetchAction.inputSchema.filter(function(f) { return f.name === name; })[0]; }

test('Read is a choice: a whole table or a query', function() {
  var mode = field('mode');
  assert.deepStrictEqual(mode.options.map(function(o) { return o.value; }), ['table', 'query']);
  assert.strictEqual(mode.default, undefined, 'no default: what was given decides');
});

test('nothing chosen: SQL given reads the SQL, a table given reads the table', function() {
  var sh = require('@xeplr/schema-handler');
  var sqlOnly = sh.applySchema(fetchAction.inputSchema, { dbType: 'postgres', connection: {}, sql: 'select 1' });
  assert.strictEqual(sqlOnly.mode, undefined, 'no "table" filled in for a step that wrote SQL');
  var built = fetchAction._buildFetchSql({ quoteIdent: function(t) { return '"' + t + '"'; } }, sqlOnly);
  assert.strictEqual(built.sql, 'select 1');
  var tableOnly = fetchAction._buildFetchSql({ quoteIdent: function(t) { return '"' + t + '"'; } }, { table: 'orders' });
  assert.strictEqual(tableOnly.sql, 'SELECT * FROM "orders"');
  assert.throws(function() { fetchAction._buildFetchSql({ quoteIdent: String }, {}); }, /requires input.table/, 'neither: says what is missing');
});

test('a table is picked from the chosen database, and asked only when reading a table', function() {
  assert.strictEqual(field('table').optionsFrom, 'tables');
  assert.strictEqual(field('table').dependsOn, 'dbInfoId');
  assert.deepStrictEqual(field('table').showWhen, { field: 'mode', equals: 'table', orUnset: true });
  assert.deepStrictEqual(field('sql').showWhen, { field: 'mode', equals: 'query' });
  assert.deepStrictEqual(field('params').showWhen, { field: 'mode', equals: 'query' });
});

test('a mode outside the two is refused before anything connects', async function() {
  var out = await runAction(fetchAction, { dbType: 'postgres', connection: { host: '127.0.0.1' }, mode: 'tables', table: 't' });
  assert.strictEqual(out.status, 'failed');
  assert.match(out.error.message, /mode/);
});
