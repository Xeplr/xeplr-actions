// google-analytics — a GA4 property's report through the Data API's
// runReport, against a local stand-in for Google (the real one: a live test
// once a property is connected). What it asks (dimensions, metrics, the range,
// a fixed order, pages), how rows come out (date as a date, metrics as
// numbers), every page read, and Google's refusals said as what to do. The
// service-account sign-in itself is the Google Sheets reader's, tested there.
var assert = require('node:assert');
var http = require('node:http');
var { test } = require('node:test');

var ga = require('../../lib/builtins/connectors/google-analytics');
var sources = require('../../lib/move/readers');

function googleStandIn(answer) {
  var asked = [];
  var server = http.createServer(function(req, res) {
    var body = '';
    req.on('data', function(c) { body += c; });
    req.on('end', function() {
      var b = body ? JSON.parse(body) : {};
      asked.push({ method: req.method, path: req.url, body: b, auth: req.headers.authorization });
      var out = answer(req.url, b);
      res.writeHead(out.status || 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out.body));
    });
  });
  return new Promise(function(resolve) { server.listen(0, '127.0.0.1', function() { resolve({ server: server, asked: asked }); }); });
}

async function all(iterable) {
  var out = [];
  for await (var row of await iterable) out.push(row);
  return out;
}

function conn(g, extra) {
  return Object.assign({ baseUrl: 'http://127.0.0.1:' + g.server.address().port + '/v1beta', auth: { type: 'bearer', token: 'ya29.test' }, propertyId: '123456789' }, extra || {});
}

var HEAD = { dimensionHeaders: [{ name: 'date' }, { name: 'sessionSource' }],
  metricHeaders: [{ name: 'sessions', type: 'TYPE_INTEGER' }, { name: 'totalRevenue', type: 'TYPE_CURRENCY' }, { name: 'engagementRate', type: 'TYPE_FLOAT' }] };
function row(day, source, sessions) {
  return { dimensionValues: [{ value: day }, { value: source }], metricValues: [{ value: String(sessions) }, { value: '1450.5' }, { value: '0.62' }] };
}

test('Google Analytics: a report by day, every page, date as a date and metrics as numbers', async function() {
  // 3 rows in pages of 2: the stand-in pages by the offset asked for.
  var rows = [row('20261210', 'google', 40), row('20261210', 'facebook', 12), row('20261211', 'google', 38)];
  var g = await googleStandIn(function(url, b) {
    return { body: Object.assign({}, HEAD, { rows: rows.slice(b.offset, b.offset + 2), rowCount: rows.length }) };
  });
  try {
    var input = { connection: conn(g), dimensions: ['date', 'sessionSource'], metrics: ['sessions', 'totalRevenue', 'engagementRate'], since: '2026-12-10', until: '2026-12-11' };
    // The stand-in answers two rows a page, so the reader has to ask again from where it ended.
    var got = await all(ga.read(input, {}));
    assert.deepStrictEqual(got[0], { date: '2026-12-10', sessionSource: 'google', sessions: 40, totalRevenue: 1450.5, engagementRate: 0.62 });
    assert.strictEqual(got.length, 3, 'every row, across pages');
    var first = g.asked[0];
    assert.strictEqual(first.method, 'POST');
    assert.strictEqual(first.path, '/v1beta/properties/123456789:runReport');
    assert.strictEqual(first.auth, 'Bearer ya29.test');
    assert.deepStrictEqual(first.body.dateRanges, [{ startDate: '2026-12-10', endDate: '2026-12-11' }]);
    assert.deepStrictEqual(first.body.orderBys, [{ dimension: { dimensionName: 'date' } }, { dimension: { dimensionName: 'sessionSource' } }], 'a fixed order: pages neither repeat nor skip');
    assert.deepStrictEqual(g.asked.map(function(a) { return a.body.offset; }), [0, 2], 'the next page from where the last ended, until rowCount');
  } finally { g.server.close(); }
});

test('Google Analytics: no range is the last 30 days; a job\'s window is the range', function() {
  assert.deepStrictEqual(ga._requestOf({ metrics: ['sessions'] }, {}).dateRanges, [{ startDate: '30daysAgo', endDate: 'today' }]);
  assert.deepStrictEqual(ga._requestOf({ metrics: ['sessions'] }, { since: '2026-12-01' }).dateRanges, [{ startDate: '2026-12-01', endDate: 'today' }]);
});

test('Google Analytics: names are Google\'s names only, and Google\'s limits are said before asking', function() {
  assert.throws(function() { ga._requestOf({ metrics: [] }, {}); }, { code: 'METRICS_REQUIRED' });
  assert.throws(function() { ga._requestOf({ metrics: ['sessions"}],"x":["'] }, {}); }, { code: 'NAME_INVALID' });
  var eleven = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k'];
  assert.throws(function() { ga._requestOf({ metrics: eleven }, {}); }, { code: 'TOO_MANY_METRICS' });
  assert.throws(function() { ga._requestOf({ metrics: ['sessions'], dimensions: eleven }, {}); }, { code: 'TOO_MANY_DIMENSIONS' });
  assert.ok(ga._requestOf({ metrics: ['customEvent:plan_value'] }, {}), 'a custom metric\'s name is a name');
});

test('Google Analytics: the property is the number, from the input or the connection — never the G- id', function() {
  assert.strictEqual(ga._propertyOf({ propertyId: 'properties/987' }, {}), '987');
  assert.strictEqual(ga._propertyOf({}, { propertyId: '123' }), '123');
  assert.throws(function() { ga._propertyOf({}, {}); }, { code: 'PROPERTY_REQUIRED' });
  assert.throws(function() { ga._propertyOf({ propertyId: 'G-ABC123' }, {}); }, function(e) { return e.code === 'PROPERTY_INVALID' && /measurement id/.test(e.message); });
});

test('Google Analytics: Google\'s refusals say what to do', async function() {
  var answers = {
    '/v1beta/properties/1:runReport': { status: 403, body: { error: { status: 'PERMISSION_DENIED', message: 'User does not have sufficient permissions for this property.' } } },
    '/v1beta/properties/2:runReport': { status: 403, body: { error: { status: 'PERMISSION_DENIED', message: 'Google Analytics Data API has not been used in project 42 before or it is disabled.' } } },
    '/v1beta/properties/3:runReport': { status: 400, body: { error: { status: 'INVALID_ARGUMENT', message: 'Field sessionz is not a valid metric.' } } }
  };
  var g = await googleStandIn(function(url) { return answers[url] || { status: 404, body: {} }; });
  try {
    var read = function(p) { return all(ga.read({ connection: conn(g, { propertyId: p }), metrics: ['sessions'] }, {})); };
    await assert.rejects(read('1'), function(e) { return e.code === 'GA_PERMISSION' && /Viewer/.test(e.message); });
    await assert.rejects(read('2'), function(e) { return e.code === 'GA_API_DISABLED' && /APIs & Services/.test(e.message); });
    await assert.rejects(read('3'), function(e) { return e.code === 'GA_INVALID' && /sessionz/.test(e.message); });
  } finally { g.server.close(); }
});

test('Google Analytics sync: 11 kinds, each by day and within Google\'s limits, a table each', function() {
  var kinds = sources.syncKinds('google-analytics');
  assert.strictEqual(kinds.length, 11);
  assert.strictEqual(new Set(kinds.map(function(k) { return k.table; })).size, 11);
  kinds.forEach(function(k) {
    assert.ok(/^ga_[a-z_]+$/.test(k.table) && k.dateColumn === 'date' && k.settings.dimensions[0] === 'date', k.key);
    assert.ok(k.settings.metrics.length <= 10 && k.settings.dimensions.length <= 9, k.key);
    assert.ok(ga._requestOf(k.settings, {}), k.key);
  });
  assert.strictEqual(sources.readerFor('google-analytics').connection, 'api');
});
