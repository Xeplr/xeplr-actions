// @flags: --test-concurrency=1
// A Google Sheet read by its link alone ("Anyone with the link"), against a
// local stand-in that answers as Google's query address does (…/gviz/tq,
// `select * limit N offset M`, the JSON wrapped in setResponse). The rows go
// into real Postgres through the move action. The real Google answer was
// checked by hand on a 158k-row sheet (the live test reads one when
// GOOGLE_SHEET_LINK is set: connectors.live.test.js).
var db = require('../helpers/databases');
var test = db.testWith('pg');
var assert = require('node:assert');
var http = require('http');

var actions = require('../../index');
var driver = require('../../lib/drivers/db/postgres');
var move = require('../../lib/builtins/move');
var sources = require('../../lib/move/readers');
var sheets = require('../../lib/builtins/connectors/google-sheets');
var link = require('../../lib/builtins/connectors/google-sheets-link');

var CONN = db.config('pg', 'xeplr_actions_test');
var ID = '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';
var LINK = 'https://docs.google.com/spreadsheets/d/' + ID + '/edit?usp=sharing';
var COLS = [
  { id: 'A', label: 'Time', type: 'datetime' },
  { id: 'B', label: 'Event', type: 'string' },
  { id: 'C', label: 'Amount', type: 'number' },
  { id: 'D', label: 'Day', type: 'date' },
  { id: 'E', label: 'Paid', type: 'boolean' },
  { id: 'F', label: '', type: 'string' }   // unnamed trailing column: left out
];
var sheet = [];          // rows of { c: [...] } as Google sends them
var shared = true;
var asked = [];
var server = null;
var base = null;
var pool = null;
var made = [];

function rowAt(i) {
  return { c: [
    { v: 'Date(2026,11,' + (1 + (i % 28)) + ',10,' + (i % 60) + ',5)', f: 'x' },
    { v: 'event_' + i },
    { v: i * 1.5 },
    { v: 'Date(2026,0,' + (1 + (i % 28)) + ')' },
    { v: i % 2 === 0 },
    null
  ] };
}

function fill(n) { sheet = []; for (var i = 1; i <= n; i++) sheet.push(rowAt(i)); }

function answer(res, body) {
  res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
  res.end('/*O_o*/\ngoogle.visualization.Query.setResponse(' + JSON.stringify(body) + ');');
}

function tempTable() {
  var t = 'gsl_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
  made.push(t);
  return t;
}

async function run(input) {
  actions.clear();
  actions.register(move);
  var lines = [];
  var result = await actions.runAction({
    name: 'move',
    input: Object.assign({ targetDbType: 'postgres', targetConnection: CONN, sourceKind: 'google-sheets',
      // The stand-in's address, as a test points any reader at one. No sign-in: read by link.
      sourceConnection: { baseUrl: base } }, input),
    system: { log: function(text) { lines.push(text); } }
  });
  return { result: result, lines: lines };
}

test.before(async function() {
  server = http.createServer(function(req, res) {
    var u = new URL(req.url, 'http://x');
    asked.push(u.pathname + u.search);
    var m = /^\/spreadsheets\/d\/([^/]+)\/(gviz\/tq|htmlview)$/.exec(u.pathname);
    if (!m || m[1] !== ID) { res.writeHead(404); return res.end('Not found'); }
    if (!shared) {
      // Not shared: Google sends its sign-in page, with a 200.
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end('<html><a href="https://accounts.google.com/ServiceLogin">Sign in</a></html>');
    }
    if (m[2] === 'htmlview') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end('<script>items.push({name: "Sheet1", pageUrl: "x", gid: "0"});items.push({name: "Pivot \\x3d 1", pageUrl: "y", gid: "77"});</script>');
    }
    assert.strictEqual(u.searchParams.get('headers'), '1');
    var q = /^select \* limit (\d+) offset (\d+)$/.exec(u.searchParams.get('tq') || '');
    if (!q) return answer(res, { status: 'error', errors: [{ reason: 'invalid_query', detailed_message: 'bad query' }] });
    var limit = Number(q[1]);
    var offset = Number(q[2]);
    answer(res, { status: 'ok', table: { cols: COLS, rows: sheet.slice(offset, offset + limit) } });
  });
  await new Promise(function(r) { server.listen(0, '127.0.0.1', r); });
  base = 'http://127.0.0.1:' + server.address().port;
  pool = await driver.connect(CONN);
});

test.after(async function() {
  if (server) server.close();
  if (!pool) return;
  for (var t of made) {
    await pool.query('DROP TABLE IF EXISTS ' + driver.quoteIdent(t)).catch(function() {});
    await pool.query('DROP TABLE IF EXISTS ' + driver.quoteIdent(t + '_import_errors')).catch(function() {});
    await pool.query('DROP TABLE IF EXISTS ' + driver.quoteIdent(t + '__xeplr_staging')).catch(function() {});
  }
  await driver.close(pool);
});

test('the link: id and tab from any form of it', function() {
  assert.deepStrictEqual(link._parseLink(LINK), { id: ID, gid: null });
  assert.deepStrictEqual(link._parseLink('https://docs.google.com/spreadsheets/d/' + ID + '/edit#gid=1424885518'), { id: ID, gid: '1424885518' });
  assert.throws(function() { link._parseLink('not a link'); }, function(e) { return e.code === 'SHEET_REQUIRED'; });
});

test('values by their column type: dates as ISO text, numbers and booleans as they are', function() {
  assert.strictEqual(link._cellValue({ v: 'Date(2026,11,31,11,53,50)' }, { type: 'datetime' }), '2026-12-31 11:53:50');
  assert.strictEqual(link._cellValue({ v: 'Date(2026,0,5)' }, { type: 'date' }), '2026-01-05');
  assert.strictEqual(link._cellValue({ v: [9, 5, 0, 0] }, { type: 'timeofday' }), '09:05:00');
  assert.strictEqual(link._cellValue({ v: 12.5 }, { type: 'number' }), 12.5);
  assert.strictEqual(link._cellValue({ v: '' }, { type: 'string' }), null);
  assert.strictEqual(link._cellValue(null, { type: 'string' }), null);
});

test('a whole tab by its link → Postgres: every row, typed, read in pages; the last row reported', async function() {
  fill(4500);   // past the first page (2000) and into a second
  asked = [];
  var table = tempTable();
  var r = await run({ source: { spreadsheet: LINK }, targetTable: table, writeMode: 'replace' });
  assert.strictEqual(r.result.status, 'success', r.result.error && r.result.error.message);
  assert.strictEqual(r.result.output.completed, 4500);
  assert.deepStrictEqual(r.result.output.sourceState, { lastRow: 4500, check: link._fingerprintOf(sheet[4499].c) });
  var pages = asked.filter(function(a) { return /gviz/.test(a); });
  assert.strictEqual(pages.length, 2, 'two pages: 2000, then the rest');
  var rows = (await pool.query('SELECT * FROM ' + driver.quoteIdent(table) + ' ORDER BY "Amount" LIMIT 1')).rows;
  assert.strictEqual(Number(rows[0].Amount), 1.5);
  assert.strictEqual(rows[0].Event, 'event_1');
  assert.ok(!('column_6' in rows[0]), 'the unnamed trailing column is left out');
  var types = (await pool.query("SELECT column_name, data_type FROM information_schema.columns WHERE table_name = $1", [table])).rows;
  var byName = {};
  types.forEach(function(t) { byName[t.column_name] = t.data_type; });
  assert.match(byName.Time, /timestamp/);
  assert.match(byName.Day, /date|timestamp/);
  assert.strictEqual(byName.Paid, 'boolean');
});

test('only the new rows: afterRow asks Google for them alone, and they are added', async function() {
  fill(300);
  var table = tempTable();
  var first = await run({ source: { spreadsheet: LINK }, targetTable: table, writeMode: 'replace' });
  assert.strictEqual(first.result.status, 'success', first.result.error && first.result.error.message);
  var state = first.result.output.sourceState;
  assert.strictEqual(state.lastRow, 300);

  for (var i = 301; i <= 325; i++) sheet.push(rowAt(i));
  // The rows above have not moved: row 300 is as the last run read it.
  assert.strictEqual(await sources.rowCheck('google-sheets', { connection: { baseUrl: base }, spreadsheet: LINK }, state.lastRow), state.check);

  asked = [];
  var next = await run({ source: { spreadsheet: LINK, afterRow: state.lastRow }, targetTable: table, writeMode: 'append', staged: true });
  assert.strictEqual(next.result.status, 'success', next.result.error && next.result.error.message);
  assert.strictEqual(next.result.output.completed, 25);
  assert.deepStrictEqual(next.result.output.sourceState, { lastRow: 325, check: link._fingerprintOf(sheet[324].c) });
  var offsets = asked.filter(function(a) { return /gviz/.test(a); }).map(function(a) { return Number(/offset (\d+)/.exec(new URL(a, 'http://x').searchParams.get('tq'))[1]); });
  assert.ok(offsets.length && offsets.every(function(o) { return o >= 300; }), 'only rows after 300 asked for: ' + offsets.join(', '));
  var count = (await pool.query('SELECT count(*)::int AS n, count(DISTINCT "Event")::int AS d FROM ' + driver.quoteIdent(table))).rows[0];
  assert.deepStrictEqual(count, { n: 325, d: 325 });

  // Nothing new: nothing added, and the state stays where it was.
  var none = await run({ source: { spreadsheet: LINK, afterRow: 325, lastRowCheck: next.result.output.sourceState.check }, targetTable: table, writeMode: 'append', staged: true });
  assert.strictEqual(none.result.status, 'success', none.result.error && none.result.error.message);
  assert.strictEqual(none.result.output.completed, 0);
  assert.deepStrictEqual(none.result.output.sourceState, next.result.output.sourceState);
});

test('a row put in above: row n is no longer the one read, and the check says so', async function() {
  fill(50);
  var before = await sheets.rowCheck({ connection: { baseUrl: base }, spreadsheet: LINK }, 50);
  sheet.unshift(rowAt(999));
  var after = await sheets.rowCheck({ connection: { baseUrl: base }, spreadsheet: LINK }, 50);
  assert.notStrictEqual(after, before);
  assert.strictEqual(await sheets.rowCheck({ connection: { baseUrl: base }, spreadsheet: LINK }, 500), null, 'no such row');
});

test('the tabs, from the sheet\'s public page', async function() {
  var tabs = await sources.parts('google-sheets', { connection: { baseUrl: base }, spreadsheet: LINK });
  assert.deepStrictEqual(tabs, ['Sheet1', 'Pivot = 1']);
});

test('refusals: not shared by link, no such sheet — each says what to do', async function() {
  shared = false;
  try {
    var r = await run({ source: { spreadsheet: LINK }, targetTable: tempTable(), writeMode: 'replace' });
    assert.strictEqual(r.result.status, 'failed');
    assert.strictEqual(r.result.error.code, 'SHEET_NOT_PUBLIC');
    assert.match(r.result.error.message, /Anyone with the link/);
    await assert.rejects(sources.parts('google-sheets', { connection: { baseUrl: base }, spreadsheet: LINK }), function(e) { return e.code === 'SHEET_NOT_PUBLIC'; });
  } finally { shared = true; }
  var missing = await run({ source: { spreadsheet: 'https://docs.google.com/spreadsheets/d/1ZZZZZZZZZZZZZZZZZZZZZZZZZZZ/edit' }, targetTable: tempTable(), writeMode: 'replace' });
  assert.strictEqual(missing.result.error.code, 'SHEET_NOT_FOUND');
});

test('a sample reads the first page only', async function() {
  fill(4500);
  asked = [];
  var got = await sources.sample('google-sheets', { connection: { baseUrl: base }, spreadsheet: LINK }, {}, 20);
  assert.strictEqual(got.rows.length, 20);
  assert.deepStrictEqual(got.columns, ['Time', 'Event', 'Amount', 'Day', 'Paid']);
  assert.strictEqual(asked.filter(function(a) { return /gviz/.test(a); }).length, 1);
});
