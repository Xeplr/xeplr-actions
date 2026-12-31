// A Google Sheet read WITH a connection (the Sheets API, values.get), only its
// new rows, against a local stand-in that answers as the Sheets API v4 does:
// the tab's grid, a row's number formats, and values by A1 range. The sign-in
// is a bearer token (a real connection's service-account token is signIn.js's,
// tested there); what is tested here is the reading. Also the link reader's
// failures (no answer in time, nobody at the address, Google's own refusal)
// and rowCheck on a kind without numbered rows. No database.
var test = require('node:test');
var assert = require('node:assert');
var http = require('http');

var sheets = require('../../lib/builtins/connectors/google-sheets');
var link = require('../../lib/builtins/connectors/google-sheets-link');
var sources = require('../../lib/move/readers');

var ID = '1KeyedSheetTest0123456789abcdefghijk';
var HEADER = ['Event', 'Amount', ''];
var values = [];          // data rows under the header, as Google keeps them (unformatted)
var server = null;
var base = null;
var asked = [];

function fill(n) { values = []; for (var i = 1; i <= n; i++) values.push(['event_' + i, i]); }

function json(res, body) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); }

/** 'Sheet1'!A5:B9 → { from: 5, to: 9 } */
function rowsOf(range) {
  var m = /!A(\d+):[A-Z]+(\d+)$/.exec(range);
  return { from: Number(m[1]), to: Number(m[2]) };
}

test.before(async function() {
  server = http.createServer(function(req, res) {
    var u = new URL(req.url, 'http://x');
    asked.push(decodeURIComponent(u.pathname));
    assert.strictEqual(req.headers.authorization, 'Bearer test-token');
    if (u.pathname === '/spreadsheets/' + ID && u.searchParams.get('ranges')) {
      return json(res, { sheets: [{ data: [{ rowData: [{ values: [{}, {}] }] }] }] });
    }
    if (u.pathname === '/spreadsheets/' + ID) {
      return json(res, { properties: { title: 'Keyed' }, sheets: [{ properties: { title: 'Sheet1', gridProperties: { rowCount: values.length + 1, columnCount: 3 } } }] });
    }
    var m = /^\/spreadsheets\/[^/]+\/values\/(.+)$/.exec(u.pathname);
    if (!m) { res.writeHead(404); return res.end(); }
    var r = rowsOf(decodeURIComponent(m[1]));
    var all = [HEADER].concat(values);
    json(res, { values: all.slice(r.from - 1, r.to) });
  });
  await new Promise(function(r) { server.listen(0, '127.0.0.1', r); });
  base = 'http://127.0.0.1:' + server.address().port;
});

test.after(function() { if (server) server.close(); });

function conn() { return { baseUrl: base, auth: { type: 'bearer', token: 'test-token' } }; }

async function readAll(input) {
  var state = null;
  var rows = [];
  for await (var row of sheets.read(Object.assign({ connection: conn(), spreadsheet: ID }, input), { onSourceState: function(s) { state = s; } })) rows.push(row);
  return { rows: rows, state: state };
}

test('with a connection: every row, and where the read ended', async function() {
  fill(30);
  var got = await readAll({});
  assert.strictEqual(got.rows.length, 30);
  assert.deepStrictEqual(got.rows[0], { Event: 'event_1', Amount: 1 });
  assert.strictEqual(got.state.lastRow, 30);
  assert.strictEqual(got.state.check, await sheets.rowCheck({ connection: conn(), spreadsheet: ID }, 30));
});

test('with a connection: afterRow reads only the rows after it, from the sheet row past them', async function() {
  fill(30);
  asked = [];
  var got = await readAll({ afterRow: 25 });
  assert.deepStrictEqual(got.rows.map(function(r) { return r.Event; }), ['event_26', 'event_27', 'event_28', 'event_29', 'event_30']);
  assert.strictEqual(got.state.lastRow, 30);
  assert.ok(asked.some(function(a) { return /!A27:B/.test(a); }), 'data row 26 is sheet row 27: ' + asked.join(', '));

  var none = await readAll({ afterRow: 30, lastRowCheck: got.state.check });
  assert.strictEqual(none.rows.length, 0);
  assert.deepStrictEqual(none.state, got.state, 'nothing new: the state stays');
});

test('with a connection: rowCheck sees a row put in above, and a row that is not there', async function() {
  fill(10);
  var before = await sheets.rowCheck({ connection: conn(), spreadsheet: ID }, 10);
  values.unshift(['inserted', 0]);
  assert.notStrictEqual(await sheets.rowCheck({ connection: conn(), spreadsheet: ID }, 10), before);
  assert.strictEqual(await sources.rowCheck('google-sheets', { connection: conn(), spreadsheet: ID }, 99), null);
});

test('rowCheck on a kind without numbered rows is refused by name', async function() {
  await assert.rejects(sources.rowCheck('shopify', {}, 1), function(e) { return e.code === 'NO_ROW_CHECK' && /Shopify/.test(e.message); });
});

test('by link: no answer in time, nobody at the address, and Google\'s own refusal each say so', async function() {
  var silent = http.createServer(function() { /* never answers */ });
  await new Promise(function(r) { silent.listen(0, '127.0.0.1', r); });
  try {
    await assert.rejects(link.rowCheck({ connection: { baseUrl: 'http://127.0.0.1:' + silent.address().port }, spreadsheet: ID }, 1, { timeoutMs: 300 }),
      function(e) { return e.code === 'SHEET_TIMEOUT'; });
  } finally { silent.closeAllConnections(); silent.close(); }

  var closed = await new Promise(function(r) { var s = http.createServer().listen(0, '127.0.0.1', function() { var p = s.address().port; s.close(function() { r(p); }); }); });
  await assert.rejects(link.rowCheck({ connection: { baseUrl: 'http://127.0.0.1:' + closed }, spreadsheet: ID }, 1, {}),
    function(e) { return e.code === 'SHEET_UNREACHABLE'; });

  var stopped = new AbortController();
  stopped.abort();
  await assert.rejects(link.rowCheck({ connection: { baseUrl: base }, spreadsheet: ID }, 1, { signal: stopped.signal }),
    function(e) { return e.code === 'STOPPED'; });

  var refusal = '/*O_o*/\ngoogle.visualization.Query.setResponse(' + JSON.stringify({ status: 'error', errors: [{ reason: 'invalid_query', detailed_message: 'Invalid query' }] }) + ');';
  assert.throws(function() { link._parseAnswer(refusal); }, function(e) { return e.code === 'SHEET_FAILED' && /Invalid query/.test(e.message); });
  var denied = '/*O_o*/\ngoogle.visualization.Query.setResponse(' + JSON.stringify({ status: 'error', errors: [{ reason: 'access_denied' }] }) + ');';
  assert.throws(function() { link._parseAnswer(denied); }, function(e) { return e.code === 'SHEET_NOT_PUBLIC'; });
  assert.throws(function() { link._parseAnswer('google.visualization.Query.setResponse({not json);'); }, function(e) { return e.code === 'SHEET_NOT_PUBLIC'; });
});
