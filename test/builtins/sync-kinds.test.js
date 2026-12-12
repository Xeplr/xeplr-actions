// A SYNC'S KINDS — what a Shopify or Meta Ads sync offers to tick, each one
// table — and the two Meta readers they need beyond the Insights report:
// actions as rows, and the account's campaigns / ad sets / ads. Meta's Graph
// API is a local stand-in here (the real one: connectors.live.test.js); the
// Shopify kinds were checked against a real store when they were written.
var assert = require('node:assert');
var http = require('node:http');
var { test } = require('node:test');

var sources = require('../../lib/move/readers');
var shopify = require('../../lib/builtins/connectors/shopify-analytics');
var meta = require('../../lib/builtins/connectors/meta-ads');

function graphStandIn() {
  var asked = [];
  var server = http.createServer(function(req, res) {
    var body = '';
    req.on('data', function(c) { body += c; });
    req.on('end', function() {
      function send(obj) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); }
      var url = new URL(req.url, 'http://x');
      asked.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body: body });
      if (req.headers.authorization !== 'Bearer EAAtest') { res.writeHead(400); return res.end(JSON.stringify({ error: { message: 'Invalid OAuth access token.', code: 190 } })); }
      if (req.method === 'POST' && url.pathname === '/v26.0/act_111/insights') return send({ report_run_id: 'r1' });
      if (url.pathname === '/v26.0/r1') return send({ async_status: 'Job Completed', async_percent_completion: 100 });
      if (url.pathname === '/v26.0/r1/insights') {
        return send({ data: [
          { account_id: '111', campaign_id: '9', adset_id: '90', ad_id: '900', date_start: '2026-12-10', date_stop: '2026-12-10',
            actions: [{ action_type: 'link_click', value: '31' }, { action_type: 'purchase', value: '2' }],
            action_values: [{ action_type: 'purchase', value: '1450.50' }] },
          { account_id: '111', campaign_id: '9', adset_id: '90', ad_id: '901', date_start: '2026-12-10', date_stop: '2026-12-10' }
        ], paging: { cursors: {} } });
      }
      if (url.pathname === '/v26.0/act_111/campaigns') {
        if (url.searchParams.get('after') !== 'p2') {
          return send({ data: [{ id: '9', name: 'Diwali', status: 'ACTIVE', effective_status: 'ACTIVE', objective: 'OUTCOME_SALES', daily_budget: '50000' }],
            paging: { next: 'http://' + req.headers.host + '/v26.0/act_111/campaigns?after=p2&limit=500' } });
        }
        return send({ data: [{ id: '10', name: 'Winter', status: 'PAUSED', effective_status: 'PAUSED', objective: 'OUTCOME_TRAFFIC' }], paging: {} });
      }
      res.writeHead(404); res.end('{}');
    });
  });
  return new Promise(function(resolve) { server.listen(0, '127.0.0.1', function() { resolve({ server: server, asked: asked }); }); });
}

async function all(iterable) {
  var out = [];
  for await (var row of await iterable) out.push(row);
  return out;
}

test('Shopify sync: 30 kinds, each a day-by-day report of every measure, a table each', function() {
  var kinds = sources.syncKinds('shopify');
  assert.strictEqual(kinds.length, 30);
  assert.strictEqual(new Set(kinds.map(function(k) { return k.table; })).size, 30, 'every table its own');
  kinds.forEach(function(k) {
    assert.ok(/^shopify_[a-z_]+$/.test(k.table) && k.group && k.label && k.dateColumn === 'day', k.key);
    assert.strictEqual(k.settings.dataset, k.key);
    assert.strictEqual(k.settings.timeGrain, 'day');
    // Each builds a report the reader accepts (plain names only, a fixed order).
    var q = shopify._buildQuery(k.settings, { since: '2026-12-01', until: '2026-12-07' });
    assert.ok(q.indexOf('FROM ' + k.key + ' SHOW ') === 0 && /TIMESERIES day SINCE 2026-12-01 UNTIL 2026-12-07 ORDER BY day ASC/.test(q), q);
  });
  var sales = kinds.filter(function(k) { return k.key === 'sales'; })[0];
  assert.ok(sales.settings.measures.indexOf('net_sales') !== -1 && sales.settings.measures.indexOf('gross_returns') === -1, 'deprecated measures left out');
  var chargebacks = kinds.filter(function(k) { return k.key === 'chargebacks'; })[0];
  assert.ok(chargebacks.settings.measures.every(function(m) { return !/rolling_90d/.test(m); }), 'rolling rates left out: Shopify refuses them beside daily ones');
});

test('Meta sync: 9 kinds — results by day and by split, actions, campaigns / ad sets / ads', function() {
  var kinds = sources.syncKinds('meta-ads');
  assert.deepStrictEqual(kinds.map(function(k) { return k.key; }),
    ['daily', 'age_gender', 'country', 'placement', 'device', 'actions', 'campaigns', 'adsets', 'ads']);
  kinds.forEach(function(k) { assert.ok(meta.ROWS.indexOf(k.settings.rows) !== -1 && k.table && k.description, k.key); });
  assert.deepStrictEqual(kinds[1].settings.breakdowns, ['age', 'gender']);
  assert.strictEqual(kinds[5].dateColumn, 'date_start');
  assert.strictEqual(kinds[6].dateColumn, null, 'structure has no day: read whole');
  assert.deepStrictEqual(sources.syncKinds('files'), [], 'a kind with no fixed list offers none');
  // The list is a copy: changing what one sync took never changes the next one's.
  kinds[0].settings.fields.push('x');
  assert.ok(sources.syncKinds('meta-ads')[0].settings.fields.indexOf('x') === -1);
});

test('Meta: actions as rows — a row per ad, day and action, with its count and value', async function() {
  var g = await graphStandIn();
  try {
    var conn = { baseUrl: 'http://127.0.0.1:' + g.server.address().port + '/v26.0', auth: { type: 'bearer', token: 'EAAtest' } };
    var rows = await all(meta.read({ connection: conn, adAccountIds: ['111'], rows: 'actions', level: 'campaign', fields: ['spend'],
      timeIncrement: '1', since: '2026-12-10', until: '2026-12-10' }, {}));
    assert.deepStrictEqual(rows, [
      { account_id: '111', campaign_id: '9', adset_id: '90', ad_id: '900', date_start: '2026-12-10', date_stop: '2026-12-10', action_type: 'link_click', actions: 31, action_value: null },
      { account_id: '111', campaign_id: '9', adset_id: '90', ad_id: '900', date_start: '2026-12-10', date_stop: '2026-12-10', action_type: 'purchase', actions: 2, action_value: 1450.5 }
    ]);
    var started = g.asked.filter(function(a) { return a.method === 'POST'; })[0];
    var params = Object.fromEntries(new URLSearchParams(started.body));
    assert.strictEqual(params.level, 'ad', 'actions are always read at the ad');
    assert.ok(/actions,action_values/.test(params.fields) && !/spend/.test(params.fields), params.fields);
  } finally { g.server.close(); }
});

test('Meta: an account\'s campaigns, every page, the id named for what it is', async function() {
  var g = await graphStandIn();
  try {
    var conn = { baseUrl: 'http://127.0.0.1:' + g.server.address().port + '/v26.0', auth: { type: 'bearer', token: 'EAAtest' } };
    var rows = await all(meta.read({ connection: conn, adAccountIds: ['act_111'], rows: 'campaigns' }, {}));
    assert.deepStrictEqual(rows.map(function(r) { return [r.account_id, r.campaign_id, r.name, r.status, r.daily_budget]; }),
      [['111', '9', 'Diwali', 'ACTIVE', 50000], ['111', '10', 'Winter', 'PAUSED', undefined]]);
    assert.ok(!('id' in rows[0]));
    var first = g.asked.filter(function(a) { return a.path === '/v26.0/act_111/campaigns'; })[0];
    assert.ok(/objective/.test(first.query.fields) && first.query.limit === '500', first.query);
    await assert.rejects(all(meta.read({ connection: conn, adAccountIds: ['111'], rows: 'creatives' }, {})), { code: 'ROWS_INVALID' });
  } finally { g.server.close(); }
});
