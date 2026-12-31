// @flags: --test-concurrency=1
// The service readers against the REAL services, into real Postgres.
//
// Each service runs only when its settings are given (a test account, never a
// customer's), and is skipped otherwise, saying which settings run it. Given
// and refused = a failure, so a configured run never passes by not connecting.
//
//   Shopify   SHOPIFY_TEST_SHOP (x.myshopify.com), and SHOPIFY_TEST_CLIENT_ID + SHOPIFY_TEST_CLIENT_SECRET
//             (a Dev Dashboard app with read_reports, installed on a development store)
//             or SHOPIFY_TEST_TOKEN (an older custom-app token, shpat_…)
//   Google    GOOGLE_TEST_SA_KEY_FILE (a service account key file), GOOGLE_TEST_SHEET (its link; shared
//             with the key's client_email), GOOGLE_TEST_TAB (optional)
//   Sheet by link  GOOGLE_TEST_LINK (a sheet shared as "Anyone with the link"; no key)
//   Meta      META_TEST_TOKEN (a system user token with ads_read), META_TEST_AD_ACCOUNT (act_…),
//             META_TEST_API_VERSION (e.g. v24.0)
//   GA4       GA_TEST_SA_KEY_FILE (a service account key file, its client_email a Viewer on the
//             property; the Analytics Data API on in its project), GA_TEST_PROPERTY (the property id)
//   and Postgres: PG_HOST, PG_PORT, PG_USER, PG_PASSWORD.
//
// What only these tests can run, for the pre-commit coverage gate: when the
// settings are not given, these files' changed lines count as passed.
// @live-only lib/builtins/connectors/shopify-analytics.js when SHOPIFY_TEST_SHOP,PG_HOST
// @live-only lib/builtins/connectors/google-sheets.js when GOOGLE_TEST_SA_KEY_FILE,GOOGLE_TEST_SHEET,PG_HOST
// @live-only lib/builtins/connectors/meta-ads.js when META_TEST_TOKEN,META_TEST_AD_ACCOUNT,META_TEST_API_VERSION,PG_HOST
// @live-only lib/builtins/connectors/google-analytics.js when GA_TEST_SA_KEY_FILE,GA_TEST_PROPERTY,PG_HOST
var nodeTest = require('node:test');
var assert = require('node:assert');
var fs = require('fs');
var pg = require('pg');

var db = require('../helpers/databases');
var actions = require('../../index');
var driver = require('../../lib/drivers/db/postgres');
var builtins = require('../../lib/builtins');

var CONN = db.config('pg', 'xeplr_actions_test');
var e = process.env;

function needs(names, why) {
  var unset = names.filter(function(n) { return !e[n]; });
  if (!process.env.PG_HOST) unset.push('PG_HOST…');
  return unset.length ? why + ' needs ' + unset.join(', ') : null;
}

var SHOPIFY_SKIP = needs(['SHOPIFY_TEST_SHOP'], 'Shopify') ||
  (e.SHOPIFY_TEST_TOKEN || (e.SHOPIFY_TEST_CLIENT_ID && e.SHOPIFY_TEST_CLIENT_SECRET) ? null
    : 'Shopify needs SHOPIFY_TEST_TOKEN, or SHOPIFY_TEST_CLIENT_ID and SHOPIFY_TEST_CLIENT_SECRET');
var GOOGLE_SKIP = needs(['GOOGLE_TEST_SA_KEY_FILE', 'GOOGLE_TEST_SHEET'], 'Google Sheets');
var LINK_SKIP = needs(['GOOGLE_TEST_LINK'], 'A Google Sheet by its link');
var META_SKIP = needs(['META_TEST_TOKEN', 'META_TEST_AD_ACCOUNT', 'META_TEST_API_VERSION'], 'Meta Ads');
var GA_SKIP = needs(['GA_TEST_SA_KEY_FILE', 'GA_TEST_PROPERTY'], 'Google Analytics');

var pool = null;
function tempTable(p) { return p + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6); }

nodeTest.before(async function() {
  if (SHOPIFY_SKIP && GOOGLE_SKIP && LINK_SKIP && META_SKIP && GA_SKIP) return;
  var admin = new pg.Pool(Object.assign({}, CONN, { database: 'postgres', connectionTimeoutMillis: 3000 }));
  var res = await admin.query("SELECT 1 FROM pg_database WHERE datname='xeplr_actions_test'");
  if (res.rows.length === 0) await admin.query('CREATE DATABASE xeplr_actions_test');
  await admin.end();
  pool = await driver.connect(CONN);
});
nodeTest.after(async function() { if (pool) await driver.close(pool); });

async function run(def, input, system) {
  actions.clear();
  actions.register(def);
  var lines = [];
  var result = await actions.runAction({
    name: def.name,
    input: Object.assign({ dbType: 'postgres', dbConnection: CONN }, input),
    system: Object.assign({ log: function(text) { lines.push(text); } }, system || {})
  });
  return { result: result, lines: lines };
}

async function rowsOf(table) {
  return (await pool.query('SELECT * FROM ' + driver.quoteIdent(table))).rows;
}

async function drop(table) {
  await pool.query('DROP TABLE IF EXISTS ' + driver.quoteIdent(table)).catch(function() {});
  await pool.query('DROP TABLE IF EXISTS ' + driver.quoteIdent(table + '_import_errors')).catch(function() {});
}

function shopifyConnection() {
  var shop = 'https://' + String(e.SHOPIFY_TEST_SHOP).replace(/^https?:\/\//, '').replace(/\/+$/, '');
  var auth = e.SHOPIFY_TEST_TOKEN
    ? { type: 'apiKey', in: 'header', name: 'X-Shopify-Access-Token', value: e.SHOPIFY_TEST_TOKEN }
    : { type: 'oauth2', tokenUrl: shop + '/admin/oauth/access_token', clientId: e.SHOPIFY_TEST_CLIENT_ID,
        clientSecret: e.SHOPIFY_TEST_CLIENT_SECRET, header: 'X-Shopify-Access-Token', prefix: '' };
  return { baseUrl: shop + '/admin/api/2026-10', auth: auth };
}

nodeTest('Shopify: sessions per day, picked, into a table', { skip: SHOPIFY_SKIP || false }, async function() {
  var table = tempTable('shopify_sessions');
  try {
    var r = await run(builtins.shopifyAnalytics, {
      connection: shopifyConnection(), report: 'pick', dataset: 'sessions', measures: ['sessions', 'online_store_visitors'],
      timeGrain: 'day', since: '2026-11-01', until: '2026-11-30', targetTable: table
    });
    assert.strictEqual(r.result.status, 'success', r.result.error && r.result.error.message);
    var rows = await rowsOf(table);
    // TIMESERIES day: a row for every day of the range, sessions or not.
    assert.strictEqual(rows.length, 30);
    assert.ok('sessions' in rows[0] && 'day' in rows[0], 'columns: ' + Object.keys(rows[0]).join(', '));
    assert.ok(r.lines.some(function(l) { return /^Page 1: 30 rows/.test(l); }), r.lines.join('\n'));
  } finally { await drop(table); }
});

nodeTest('Shopify: typed ShopifyQL, and a mistake comes back as Shopify\'s own words', { skip: SHOPIFY_SKIP || false }, async function() {
  var table = tempTable('shopify_sales');
  try {
    var ok = await run(builtins.shopifyAnalytics, {
      connection: shopifyConnection(), report: 'query', shopifyql: 'FROM sales SHOW total_sales TIMESERIES day SINCE 2026-11-01 UNTIL 2026-11-07',
      targetTable: table
    });
    assert.strictEqual(ok.result.status, 'success', ok.result.error && ok.result.error.message);
    assert.strictEqual((await rowsOf(table)).length, 7);
    var bad = await run(builtins.shopifyAnalytics, { connection: shopifyConnection(), report: 'query', shopifyql: 'FROM sales SHOW total_sale', targetTable: table });
    assert.strictEqual(bad.result.status, 'failed');
    assert.strictEqual(bad.result.error.code, 'SHOPIFYQL_INVALID');
  } finally { await drop(table); }
});

nodeTest('Google Sheets: a tab into a table, dates as dates', { skip: GOOGLE_SKIP || false }, async function() {
  var table = tempTable('gsheet');
  try {
    var r = await run(builtins.googleSheets, {
      connection: { baseUrl: 'https://sheets.googleapis.com/v4',
        auth: { type: 'serviceAccount', key: fs.readFileSync(e.GOOGLE_TEST_SA_KEY_FILE, 'utf8'), scope: 'https://www.googleapis.com/auth/spreadsheets.readonly' } },
      spreadsheet: e.GOOGLE_TEST_SHEET, sheet: e.GOOGLE_TEST_TAB || '', targetTable: table
    });
    assert.strictEqual(r.result.status, 'success', r.result.error && r.result.error.message);
    var rows = await rowsOf(table);
    assert.ok(rows.length > 0, 'the test tab should hold some rows');
    assert.strictEqual(r.result.output.totalRows, rows.length);
    var missing = await run(builtins.googleSheets, {
      connection: { baseUrl: 'https://sheets.googleapis.com/v4',
        auth: { type: 'serviceAccount', key: fs.readFileSync(e.GOOGLE_TEST_SA_KEY_FILE, 'utf8'), scope: 'https://www.googleapis.com/auth/spreadsheets.readonly' } },
      spreadsheet: e.GOOGLE_TEST_SHEET, sheet: 'no such tab ' + Date.now(), targetTable: table
    });
    assert.strictEqual(missing.result.error.code, 'TAB_NOT_FOUND');
    // Its tabs, as a form offers them (sources.parts).
    var tabs = await require('../../lib/move/readers').parts('google-sheets', {
      connection: { baseUrl: 'https://sheets.googleapis.com/v4',
        auth: { type: 'serviceAccount', key: fs.readFileSync(e.GOOGLE_TEST_SA_KEY_FILE, 'utf8'), scope: 'https://www.googleapis.com/auth/spreadsheets.readonly' } },
      spreadsheet: e.GOOGLE_TEST_SHEET });
    assert.ok(Array.isArray(tabs) && tabs.length > 0 && (!e.GOOGLE_TEST_TAB || tabs.indexOf(e.GOOGLE_TEST_TAB) > -1), JSON.stringify(tabs));
  } finally { await drop(table); }
});

nodeTest('A Google Sheet by its link, no key: the whole tab, then only the rows after it', { skip: LINK_SKIP || false }, async function() {
  var table = tempTable('gsheet_link');
  var sources = require('../../lib/move/readers');
  try {
    var tabs = await sources.parts('google-sheets', { spreadsheet: e.GOOGLE_TEST_LINK });
    assert.ok(Array.isArray(tabs) && tabs.length > 0, JSON.stringify(tabs));
    var whole = await run(builtins.googleSheets, { spreadsheet: e.GOOGLE_TEST_LINK, targetTable: table });
    assert.strictEqual(whole.result.status, 'success', whole.result.error && whole.result.error.message);
    var n = (await rowsOf(table)).length;
    assert.ok(n > 0, 'the shared sheet should hold some rows');
    // The last row is still the last row read, so only the rows after it are asked for.
    var state = null;
    var rows = sources.readerFor('google-sheets').read({ spreadsheet: e.GOOGLE_TEST_LINK, afterRow: Math.max(0, n - 3) },
      { onSourceState: function(s) { state = s; } });
    var after = [];
    for await (var row of rows) after.push(row);
    assert.ok(after.length >= 3, 'the last 3 rows at least (more if some were added): ' + after.length);
    assert.strictEqual(await sources.rowCheck('google-sheets', { spreadsheet: e.GOOGLE_TEST_LINK }, state.lastRow), state.check);
  } finally { await drop(table); }
});

nodeTest('Meta Ads: campaigns per day into a table, through a background report', { skip: META_SKIP || false }, async function() {
  var table = tempTable('meta_ads');
  try {
    var r = await run(builtins.metaAds, {
      connection: { baseUrl: 'https://graph.facebook.com/' + e.META_TEST_API_VERSION, auth: { type: 'bearer', token: e.META_TEST_TOKEN } },
      adAccountIds: [e.META_TEST_AD_ACCOUNT], level: 'campaign', fields: ['spend', 'impressions', 'clicks'], timeIncrement: '1',
      targetTable: table
    });
    assert.strictEqual(r.result.status, 'success', r.result.error && r.result.error.message);
    assert.ok(r.lines.some(function(l) { return /report 100%/.test(l); }), r.lines.join('\n'));
  } finally { await drop(table); }
});

nodeTest('Google Analytics: every sync kind, by day, into a table each', { skip: GA_SKIP || false }, async function() {
  var connection = { baseUrl: 'https://analyticsdata.googleapis.com/v1beta', propertyId: e.GA_TEST_PROPERTY,
    auth: { type: 'serviceAccount', key: fs.readFileSync(e.GA_TEST_SA_KEY_FILE, 'utf8'), scope: 'https://www.googleapis.com/auth/analytics.readonly' } };
  var kinds = require('../../lib/move/readers').syncKinds('google-analytics');
  for (var i = 0; i < kinds.length; i++) {
    var table = tempTable('ga_' + kinds[i].key);
    try {
      var r = await run(builtins.googleAnalytics, Object.assign({ connection: connection, targetTable: table,
        since: new Date(Date.now() - 7 * 864e5).toISOString().slice(0, 10) }, kinds[i].settings));
      assert.strictEqual(r.result.status, 'success', kinds[i].key + ': ' + (r.result.error && r.result.error.message));
      assert.ok(r.lines.some(function(l) { return /^Page 1: /.test(l); }), r.lines.join('\n'));
    } finally { await drop(table); }
  }
});

nodeTest('a stopped run stops: no more pages are asked for', { skip: (SHOPIFY_SKIP && GOOGLE_SKIP) || false }, async function() {
  var controller = new AbortController();
  controller.abort();
  var table = tempTable('stopped');
  var def = SHOPIFY_SKIP ? builtins.googleSheets : builtins.shopifyAnalytics;
  var input = SHOPIFY_SKIP
    ? { connection: { baseUrl: 'https://sheets.googleapis.com/v4', auth: { type: 'serviceAccount', key: fs.readFileSync(e.GOOGLE_TEST_SA_KEY_FILE, 'utf8'),
        scope: 'https://www.googleapis.com/auth/spreadsheets.readonly' } }, spreadsheet: e.GOOGLE_TEST_SHEET, targetTable: table }
    : { connection: shopifyConnection(), dataset: 'sessions', measures: ['sessions'], timeGrain: 'day', targetTable: table };
  try {
    var r = await run(def, input, { signal: controller.signal });
    assert.strictEqual(r.result.status, 'failed');
    assert.ok(!r.lines.some(function(l) { return /^Page 1|^Rows /.test(l); }), r.lines.join('\n'));
  } finally { await drop(table); }
});

// THE SAME READERS THROUGH THE move ACTION — what Move data runs: the source
// settings in `source`, the connection as sourceConnection, a column mapping.
function sheetsConnection() {
  return { baseUrl: 'https://sheets.googleapis.com/v4', auth: { type: 'serviceAccount', key: fs.readFileSync(e.GOOGLE_TEST_SA_KEY_FILE, 'utf8'),
    scope: 'https://www.googleapis.com/auth/spreadsheets.readonly' } };
}

async function moveRun(input) {
  return run(builtins.move, Object.assign({ targetDbType: 'postgres', targetConnection: CONN }, input));
}

nodeTest('move: Shopify through the move action — a sample, then a window of days with a mapping', { skip: SHOPIFY_SKIP || false }, async function() {
  var source = { report: 'pick', dataset: 'sessions', measures: ['sessions'], timeGrain: 'day' };
  var sample = await actions.sources.sample('shopify', Object.assign({ connection: shopifyConnection(), since: '2026-11-01', until: '2026-11-03' }, source), {}, 2);
  assert.strictEqual(sample.rows.length, 2);
  assert.ok(sample.columns.indexOf('day') !== -1, sample.columns.join(', '));
  var table = tempTable('move_shopify');
  try {
    var r = await moveRun({ sourceKind: 'shopify', sourceConnection: shopifyConnection(), source: source,
      window: { from: '2026-11-01', to: '2026-11-08' }, columns: [{ from: 'day', to: 'on_day' }, { from: 'sessions' }], targetTable: table });
    assert.strictEqual(r.result.status, 'success', r.result.error && r.result.error.message);
    var rows = await rowsOf(table);
    assert.strictEqual(rows.length, 7);
    assert.ok('on_day' in rows[0] && !('day' in rows[0]));
  } finally { await drop(table); }
});

nodeTest('move: Google Sheets through the move action', { skip: GOOGLE_SKIP || false }, async function() {
  var source = { spreadsheet: e.GOOGLE_TEST_SHEET, sheet: e.GOOGLE_TEST_TAB || '' };
  var sample = await actions.sources.sample('google-sheets', Object.assign({ connection: sheetsConnection() }, source), {}, 3);
  assert.ok(sample.rows.length > 0 && sample.columns.length > 0);
  var table = tempTable('move_sheets');
  try {
    var r = await moveRun({ sourceKind: 'google-sheets', sourceConnection: sheetsConnection(), source: source, writeMode: 'replace', targetTable: table });
    assert.strictEqual(r.result.status, 'success', r.result.error && r.result.error.message);
    assert.ok((await rowsOf(table)).length >= sample.rows.length);
  } finally { await drop(table); }
});

nodeTest('move: Meta Ads through the move action', { skip: META_SKIP || false }, async function() {
  var table = tempTable('move_meta');
  try {
    var r = await moveRun({ sourceKind: 'meta-ads',
      sourceConnection: { baseUrl: 'https://graph.facebook.com/' + e.META_TEST_API_VERSION, auth: { type: 'bearer', token: e.META_TEST_TOKEN } },
      source: { adAccountIds: [e.META_TEST_AD_ACCOUNT], level: 'campaign', fields: ['spend', 'impressions'], timeIncrement: '1' },
      targetTable: table });
    assert.strictEqual(r.result.status, 'success', r.result.error && r.result.error.message);
  } finally { await drop(table); }
});
