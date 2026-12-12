// The service readers' own logic — what they send and how they shape rows —
// with no service involved. The services themselves: connectors.live.test.js.
var assert = require('node:assert');
var crypto = require('node:crypto');
var { test } = require('node:test');

var common = require('../../lib/builtins/connectors/common');
var shopify = require('../../lib/builtins/connectors/shopify-analytics');
var sheets = require('../../lib/builtins/connectors/google-sheets');
var meta = require('../../lib/builtins/connectors/meta-ads');
var toTable = require('../../lib/uploader/toTable');
var signIn = require('../../lib/signIn');

test('Shopify: a picked report is ShopifyQL with a fixed order, so pages never repeat a row', function() {
  var q = shopify._buildQuery({ dataset: 'sessions', measures: ['sessions', 'conversion_rate'], groupBy: 'referring_channel', timeGrain: 'day' },
    { since: '2026-11-01', until: '2026-11-30' });
  assert.strictEqual(q, 'FROM sessions SHOW sessions, conversion_rate GROUP BY referring_channel TIMESERIES day ' +
    'SINCE 2026-11-01 UNTIL 2026-11-30 ORDER BY day ASC, referring_channel ASC');
  assert.strictEqual(shopify._buildQuery({ dataset: 'sales', measures: 'total_sales', timeGrain: '' }, {}), 'FROM sales SHOW total_sales');
});

test('Shopify: a picked name can only be a name, never more report text', function() {
  assert.throws(function() { shopify._buildQuery({ dataset: 'sessions', measures: ['sessions SINCE -10y'], timeGrain: 'day' }, {}); }, { code: 'NAME_INVALID' });
  assert.throws(function() { shopify._buildQuery({ dataset: 'sessions', measures: [], timeGrain: 'day' }, {}); }, { code: 'MEASURES_REQUIRED' });
  assert.throws(function() { shopify._buildQuery({ dataset: 'sessions', measures: ['sessions'], timeGrain: 'fortnight' }, {}); }, { code: 'GRAIN_INVALID' });
});

test('Shopify: a typed report is read in pages unless it has its own LIMIT', function() {
  var typed = shopify._reportOf({ report: 'query', shopifyql: 'FROM sessions SHOW sessions TIMESERIES day SINCE -30d;' }, {});
  assert.deepStrictEqual(typed, { text: 'FROM sessions SHOW sessions TIMESERIES day SINCE -30d', paged: true, typed: true });
  assert.strictEqual(shopify._reportOf({ report: 'query', shopifyql: 'FROM sales SHOW total_sales LIMIT 50' }, {}).paged, false);
  assert.throws(function() { shopify._reportOf({ report: 'query', shopifyql: '  ' }, {}); }, { code: 'QUERY_REQUIRED' });
});

test('days: typed since/until win; a job window [from, to) ends the day before a midnight "to"', function() {
  assert.deepStrictEqual(common.dayRange({ since: '2026-11-01', until: '2026-11-30' }), { since: '2026-11-01', until: '2026-11-30' });
  assert.deepStrictEqual(common.dayRange({ window: { from: '2026-11-01T00:00:00Z', to: '2026-12-01T00:00:00Z' } }), { since: '2026-11-01', until: '2026-11-30' });
  assert.deepStrictEqual(common.dayRange({ window: { from: '2026-11-01', to: '2026-12-01' } }), { since: '2026-11-01', until: '2026-11-30' });
  assert.deepStrictEqual(common.dayRange({ window: { from: '2026-12-03T00:00:00Z', to: '2026-12-03T15:30:00Z' } }), { since: '2026-12-03', until: '2026-12-03' });
  assert.deepStrictEqual(common.dayRange({}), { since: null, until: null });
  assert.throws(function() { common.dayRange({ since: '2026-12-01', until: '2026-11-01' }); }, { code: 'DATE_RANGE_INVALID' });
});

test('Sheets: the id from a link or by itself; anything else is refused', function() {
  var id = '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms';
  assert.strictEqual(sheets._spreadsheetIdOf('https://docs.google.com/spreadsheets/d/' + id + '/edit#gid=0'), id);
  assert.strictEqual(sheets._spreadsheetIdOf(id), id);
  assert.throws(function() { sheets._spreadsheetIdOf('my sheet'); }, { code: 'SHEET_REQUIRED' });
});

test('Sheets: header cells become names — blanks named, repeats numbered', function() {
  assert.deepStrictEqual(sheets._headerNames(['Date', '', 'Amount', 'amount', null], 5), ['Date', 'column_2', 'Amount', 'amount_2', 'column_5']);
  assert.strictEqual(sheets._columnLetter(1), 'A');
  assert.strictEqual(sheets._columnLetter(26), 'Z');
  assert.strictEqual(sheets._columnLetter(27), 'AA');
  assert.strictEqual(sheets._columnLetter(703), 'AAA');
});

test('Sheets: date cells (day numbers) become ISO dates, times and date-times', function() {
  assert.strictEqual(sheets._fromSerial(46359, 'DATE'), '2026-12-03');
  assert.strictEqual(sheets._fromSerial(0.75, 'TIME'), '18:00:00');
  assert.strictEqual(sheets._fromSerial(46359.5, 'DATE_TIME'), '2026-12-03 12:00:00');
  assert.strictEqual(sheets._fromSerial('not a day', 'DATE'), 'not a day');
});

test('Meta: numbers made numbers, ids kept as text, list measures a column per type', function() {
  var row = meta._flatRow({
    account_id: '1234567890', campaign_id: '120200000000000001', campaign_name: 'Winter', spend: '12.34', impressions: '1000', ctr: '1.5',
    date_start: '2026-11-01', actions: [{ action_type: 'link_click', value: '40' }, { action_type: 'offsite_conversion.fb_pixel_purchase', value: '3' }]
  });
  assert.deepStrictEqual(row, {
    account_id: '1234567890', campaign_id: '120200000000000001', campaign_name: 'Winter', spend: 12.34, impressions: 1000, ctr: 1.5,
    date_start: '2026-11-01', actions__link_click: 40, actions__offsite_conversion_fb_pixel_purchase: 3
  });
});

test('form hints: Meta\'s measures and splits as ticks (choices, never options a list could not match); the target table picked or named new', function() {
  var f = function(def, name) { return def.inputSchema.find(function(x) { return x.name === name; }); };
  assert.ok(f(meta, 'fields').choices.indexOf('spend') > -1 && !f(meta, 'fields').options);
  assert.ok(f(meta, 'breakdowns').choices.indexOf('country') > -1 && !f(meta, 'breakdowns').options);
  var table = f(sheets, 'targetTable');
  assert.deepStrictEqual([table.optionsFrom, table.dependsOn, table.allowNew], ['tables', 'dbInfoId', 'a new table']);
  assert.deepStrictEqual(f(sheets, 'mode').options.map(function(o) { return o.value; }), ['append', 'replace', 'new']);
});

test('Meta: ad accounts with or without act_; anything else refused', function() {
  assert.deepStrictEqual(meta._accountsOf(['act_123', ' 456 ']), ['123', '456']);
  assert.deepStrictEqual(meta._accountsOf('act_1,2'), ['1', '2']);
  assert.throws(function() { meta._accountsOf([]); }, { code: 'ACCOUNT_REQUIRED' });
  assert.throws(function() { meta._accountsOf(['act_12x']); }, { code: 'ACCOUNT_INVALID' });
});

test('maxRows: the run stops past the limit, naming it; under it every row passes', async function() {
  async function* rows(n) { for (var i = 0; i < n; i++) yield { i: i }; }
  var got = [];
  for await (var r of toTable.capRows(rows(3), 3, 'This sheet')) got.push(r);
  assert.strictEqual(got.length, 3);
  await assert.rejects(async function() { for await (var x of toTable.capRows(rows(4), 3, 'This sheet')) { void x; } },
    function(err) { return err.code === 'TOO_MANY_ROWS' && /This sheet has more than 3 rows/.test(err.message); });
  var all = 0;
  for await (var y of toTable.capRows(rows(5), 0)) { void y; all++; }
  assert.strictEqual(all, 5);
});

test('Google service account: the connection becomes a signed request Google can check with the key', function() {
  var pair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  var key = JSON.stringify({ client_email: 'reader@project.iam.gserviceaccount.com', private_key: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }),
    token_uri: 'https://oauth2.googleapis.com/token' });
  var def = signIn.fromConnection({ auth: { type: 'serviceAccount', key: key, scope: 'https://www.googleapis.com/auth/spreadsheets.readonly' } });
  assert.strictEqual(def.kind, 'jwt');
  assert.strictEqual(def.url, 'https://oauth2.googleapis.com/token');
  var body = signIn._signInBody(def).body;
  assert.strictEqual(body.grant_type, 'urn:ietf:params:oauth:grant-type:jwt-bearer');
  var parts = body.assertion.split('.');
  assert.strictEqual(parts.length, 3);
  var claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
  assert.strictEqual(claims.iss, 'reader@project.iam.gserviceaccount.com');
  assert.strictEqual(claims.aud, 'https://oauth2.googleapis.com/token');
  assert.strictEqual(claims.scope, 'https://www.googleapis.com/auth/spreadsheets.readonly');
  assert.ok(claims.exp - claims.iat === 3600);
  assert.ok(crypto.verify('RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1]), pair.publicKey, Buffer.from(parts[2], 'base64url')));
  assert.throws(function() { signIn.fromConnection({ auth: { type: 'serviceAccount', key: 'not json' } }); }, { code: 'KEY_INVALID' });
});

test('Google browser sign-in: the kept refresh token is the login', function() {
  var def = signIn.fromConnection({ auth: { type: 'oauth2', grant: 'authorization_code', tokenUrl: 'https://oauth2.googleapis.com/token',
    clientId: 'id', clientSecret: 'secret', refreshToken: 'rt' } });
  assert.strictEqual(def.kind, 'oauth2-refresh');
  assert.deepStrictEqual(signIn._signInBody(def).body, { grant_type: 'refresh_token', refresh_token: 'rt', client_id: 'id', client_secret: 'secret' });
});
