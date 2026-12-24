// @flags: --test-concurrency=1
// db-fetch stopped while its query runs: the query is cancelled IN POSTGRES
// (gone from pg_stat_activity), for a run and for a preview alike. Before, the
// signal never reached the driver and the query ran on for nobody.
// Run:  node --test test/builtins/db-fetch-stop.test.js

var db = require('../helpers/databases');
var test = db.testWith('pg');
var assert = require('node:assert');
var pg = require('pg');
var { runAction, previewAction } = require('../../lib/runner');
var dbFetch = require('../../lib/builtins/db/fetch');

var CONN = db.config('pg', 'xeplr_actions_test');
var RUN = Date.now().toString(36);
var watcher = null;

// db-fetch reads through a cursor, so Postgres shows the running statement as
// its FETCH; the pg_sleep inside it is what marks it as ours (tests run one at a time).
async function running() {
  var r = await watcher.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE state = 'active' AND query LIKE 'FETCH%__xeplr_fetch_cur%' AND wait_event = 'PgSleep' AND datname = 'xeplr_actions_test' AND pid <> pg_backend_pid()");
  return r.rows[0].n > 0;
}
async function until(fn, ms) {
  var end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await new Promise(function(r) { setTimeout(r, 50); }); }
  return false;
}

test.before(async function() {
  var admin = new pg.Pool(Object.assign({}, CONN, { database: 'postgres', connectionTimeoutMillis: 3000 }));
  var res = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', ['xeplr_actions_test']);
  if (res.rows.length === 0) await admin.query('CREATE DATABASE xeplr_actions_test');
  await admin.end();
  watcher = new pg.Pool(CONN);
});
test.after(async function() { if (watcher) await watcher.end(); });

function slowInput(mark) {
  return { dbType: 'postgres', connection: CONN, mode: 'query', sql: "SELECT pg_sleep(30), '" + mark + "' AS mark", streaming_mode: false };
}

test('a run stopped mid-query: the query is gone from Postgres', async function() {
  var mark = 'xeplr_fetchstop_run_' + RUN;
  var c = new AbortController();
  var started = Date.now();
  var done = runAction({ action: dbFetch, input: slowInput(mark), system: { signal: c.signal } });
  assert.ok(await until(function() { return running(mark); }, 5000), 'the query started');
  c.abort(new Error('Nobody is waiting for this'));
  var outcome = await done;
  assert.strictEqual(outcome.status, 'failed');
  assert.ok(Date.now() - started < 10000, 'it ended at once, not after pg_sleep(30)');
  assert.ok(await until(async function() { return !(await running(mark)); }, 3000), 'and Postgres is no longer running it');
});

test('a preview stopped mid-query: the query is gone from Postgres', async function() {
  var mark = 'xeplr_fetchstop_preview_' + RUN;
  var c = new AbortController();
  var done = previewAction({ action: dbFetch, input: slowInput(mark), system: { signal: c.signal } });
  assert.ok(await until(function() { return running(mark); }, 5000), 'the query started');
  c.abort(new Error('Nobody is waiting for this'));
  var outcome = await done;
  assert.strictEqual(outcome.status, 'failed');
  assert.ok(await until(async function() { return !(await running(mark)); }, 3000), 'and Postgres is no longer running it');
});

test('the SQL field is marked for a host\'s SQL editor', function() {
  var sql = dbFetch.inputSchema.find(function(f) { return f.name === 'sql'; });
  assert.strictEqual(sql.control, 'sql');
  var move = require('../../lib/builtins/db/move').inputSchema.find(function(f) { return f.name === 'sql'; });
  assert.strictEqual(move.control, 'sql');
});
