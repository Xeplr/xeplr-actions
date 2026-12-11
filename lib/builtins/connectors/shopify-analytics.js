// shopify-analytics action — a Shopify store's analytics into a table.
//
// Shopify's analytics (sessions, sales, conversion, traffic, …) come from its
// report language, ShopifyQL, through the Admin GraphQL API's shopifyqlQuery
// (access scope read_reports). The report is either PICKED (a dataset, its
// measures, groupings, a time grain) or TYPED as ShopifyQL — both allowed.
//
// THE CONNECTION is an ordinary saved API connection:
//   baseUrl  https://<shop>.myshopify.com/admin/api/2026-10
//   auth     { type: 'oauth2', tokenUrl: 'https://<shop>.myshopify.com/admin/oauth/access_token',
//              clientId, clientSecret, header: 'X-Shopify-Access-Token', prefix: '' }
// (an app from the Shopify Dev Dashboard, installed on the store, signing in by
// client credentials: a token for 24 hours, renewed by lib/signIn.js), or
//   auth     { type: 'apiKey', in: 'header', name: 'X-Shopify-Access-Token', value: 'shpat_…' }
// for a store that still has an older custom-app token.
//
// PAGES. A ShopifyQL answer holds at most 1,000 rows without LIMIT, so a
// report without its own LIMIT is read with LIMIT 1000 OFFSET n until a page
// comes back short. A typed report WITH a LIMIT is read once, as written.
//
// VALUES come back as text; numbers (MONEY, FLOAT, INTEGER, PERCENT, …) are
// turned into numbers by the column's dataType, dates and the rest stay text.
//
// BUDGET. ShopifyQL has its own cost budget: THROTTLED waits until the
// budget's reset time (windowResetAt), then the same page again.

var apiCall = require('../../apiCall');
var common = require('./common');

var PAGE = 1000;
var MAX_THROTTLE_WAITS = 10;

var DATASETS = [
  'sessions', 'sales', 'customers', 'returns', 'discounts', 'sales_taxes', 'subscriptions',
  'fulfillments', 'profitability', 'shipping_labels',
  'inventory', 'inventory_by_location', 'inventory_adjustment_history',
  'campaign_sales', 'campaign_sessions', 'campaign_products', 'marketing_engagements', 'shop_campaign_insights',
  'searches', 'search_queries', 'search_conversions', 'global_searches',
  'product_recommendation_conversions', 'shop_product_impressions', 'web_performance',
  'payments', 'payouts', 'fees', 'chargebacks', 'gift_cards'
];

var GRAINS = ['', 'hour', 'day', 'week', 'month', 'quarter', 'year'];

var NUMBER_TYPES = /^(MONEY|FLOAT|INTEGER|PERCENT|DECIMAL|NUMBER|DURATION|COUNT)/i;

var NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function shopError(message, code, extra) { return apiCall.apiError(message, code, extra); }

function names(list, what) {
  var out = (Array.isArray(list) ? list : String(list || '').split(','))
    .map(function(v) { return String(v || '').trim(); }).filter(Boolean);
  out.forEach(function(n) {
    // Picked names go into the report text: only plain names, so a picked
    // value can never become a different report.
    if (!NAME.test(n)) throw shopError('"' + n + '" is not a ' + what + ' name (letters, digits and _).', 'NAME_INVALID');
  });
  return out;
}

/** A picked report as ShopifyQL. */
function buildQuery(input, range) {
  var dataset = String(input.dataset || '').trim();
  if (!NAME.test(dataset)) throw shopError('Pick what to read (a dataset, e.g. sessions).', 'DATASET_REQUIRED');
  var measures = names(input.measures, 'measure');
  if (!measures.length) throw shopError('Pick at least one measure to show (e.g. sessions).', 'MEASURES_REQUIRED');
  var groupBy = names(input.groupBy, 'grouping');
  var grain = String(input.timeGrain || '').trim().toLowerCase();
  if (GRAINS.indexOf(grain) === -1) throw shopError('"' + input.timeGrain + '" is not a time grain. Grains: ' + GRAINS.filter(Boolean).join(', ') + '.', 'GRAIN_INVALID');

  var q = 'FROM ' + dataset + ' SHOW ' + measures.join(', ');
  if (groupBy.length) q += ' GROUP BY ' + groupBy.join(', ');
  if (grain) q += ' TIMESERIES ' + grain;
  if (range.since) q += ' SINCE ' + range.since;
  if (range.until) q += ' UNTIL ' + range.until;
  // A fixed order, so LIMIT/OFFSET pages neither repeat nor skip a row.
  var order = (grain ? [grain] : []).concat(groupBy);
  if (order.length) q += ' ORDER BY ' + order.map(function(c) { return c + ' ASC'; }).join(', ');
  return q;
}

/** The report text to run, and whether it is read in pages. */
function reportOf(input, range) {
  if (String(input.report || 'pick') === 'query') {
    var text = String(input.shopifyql || '').trim().replace(/;\s*$/, '');
    if (!text) throw shopError('Type the ShopifyQL report to run (FROM … SHOW …).', 'QUERY_REQUIRED');
    return { text: text, paged: !/\bLIMIT\s+\d+/i.test(text), typed: true };
  }
  return { text: buildQuery(input, range), paged: true, typed: false };
}

var GRAPHQL = 'query Report($q: String!) { shopifyqlQuery(query: $q) { ' +
  'tableData { columns { name dataType displayName } rows } parseErrors } }';

function numberOrText(value, dataType) {
  if (value === null || value === undefined || value === '') return null;
  if (NUMBER_TYPES.test(String(dataType || '')) && typeof value === 'string' && value.trim() !== '' && !isNaN(Number(value))) return Number(value);
  return value;
}

/** One page of a report: { columns, rows }, after waiting out the budget when asked to. */
async function runPage(conn, text, opts, log) {
  for (var wait = 0; ; wait++) {
    common.throwIfStopped(opts.signal);
    var answer = await apiCall.json(conn, { method: 'POST', path: '/graphql.json', body: { query: GRAPHQL, variables: { q: text } } }, opts);
    var errors = (answer && answer.errors) || [];
    var throttled = errors.filter(function(e) { return e && e.extensions && e.extensions.code === 'THROTTLED'; })[0];
    if (throttled && wait < MAX_THROTTLE_WAITS) {
      var resetAt = throttled.extensions.cost && Date.parse(throttled.extensions.cost.windowResetAt);
      var ms = resetAt && resetAt > Date.now() ? Math.min(120000, resetAt - Date.now() + 500) : 2000 * (wait + 1);
      log('Shopify\'s report budget is used up: waiting ' + Math.ceil(ms / 1000) + ' s, then the same page again',
        { phase: 'read', event: 'throttled', waitMs: ms });
      await apiCall.sleep(ms, opts.signal);
      continue;
    }
    if (errors.length) {
      var first = errors[0] || {};
      var code = first.extensions && first.extensions.code;
      if (code === 'ACCESS_DENIED') {
        throw shopError('Shopify refused the report: the app needs the read_reports access (and, for customer reports, ' +
          'protected customer data access). Add it to the app and install it again.', 'SHOPIFY_ACCESS_DENIED');
      }
      if (code === 'RESPONSE_TOO_LARGE') {
        throw shopError('Shopify says one page of this report is too large. Shorten the date range or use fewer groupings.', 'SHOPIFY_TOO_LARGE');
      }
      throw shopError('Shopify answered: ' + errors.map(function(e) { return e.message; }).join('; '), 'SHOPIFY_' + (code || 'ERROR'));
    }
    var result = answer && answer.data && answer.data.shopifyqlQuery;
    if (!result) throw shopError('Shopify sent no report back.', 'SHOPIFY_EMPTY');
    if (result.parseErrors && result.parseErrors.length) {
      throw shopError('Shopify could not read the report: ' + result.parseErrors.join('; '), 'SHOPIFYQL_INVALID');
    }
    var table = result.tableData || { columns: [], rows: [] };
    return { columns: table.columns || [], rows: Array.isArray(table.rows) ? table.rows : [] };
  }
}

/** Every row of the report, page by page. */
async function* readReport(conn, report, opts, log) {
  var offset = 0;
  for (var page = 1; ; page++) {
    var text = report.paged ? report.text + ' LIMIT ' + PAGE + (offset ? ' OFFSET ' + offset : '') : report.text;
    var got = await runPage(conn, text, opts, log);
    var types = {};
    got.columns.forEach(function(c) { types[c.name] = c.dataType; });
    log('Page ' + page + ': ' + got.rows.length + ' rows', { phase: 'read', event: 'page', page: page, rows: got.rows.length });
    for (var i = 0; i < got.rows.length; i++) {
      var r = got.rows[i];
      var row = {};
      if (Array.isArray(r)) got.columns.forEach(function(c, j) { row[c.name] = numberOrText(r[j], c.dataType); });
      else Object.keys(r).forEach(function(k) { row[k] = numberOrText(r[k], types[k]); });
      yield row;
    }
    if (!report.paged || got.rows.length < PAGE) return;
    offset += PAGE;
  }
}

/**
 * The report's rows as an async iterable: input = the source settings + connection.
 * The report is built (and a bad one refused) before the first row is asked for.
 */
function read(input, system) {
  var log = common.loggerOf(system);
  var conn = common.connectionOf(input, 'shopify-analytics');
  var report = reportOf(input, common.dayRange(input));
  var opts = { timeoutMs: input.timeoutMs || 60000, signal: system && system.signal };
  log('Shopify: ' + String(conn.baseUrl || '').replace(/\/admin\/.*$/, ''), { phase: 'start', event: 'source', service: 'shopify' });
  log('Report: ' + report.text + (report.paged ? ' (in pages of ' + PAGE + ')' : ''),
    { phase: 'start', event: 'report', typed: report.typed, paged: report.paged });
  return readReport(conn, report, opts, log);
}

module.exports = {
  name: 'shopify-analytics',
  description: 'Read a Shopify store\'s analytics (sessions, sales, conversion, traffic, …) with ShopifyQL — ' +
               'picked or typed — and load the rows into a table.',
  requires: [],
  inputSchema: common.connectionInputs('Shopify').concat([
    { name: 'report', type: 'string', default: 'pick', order: 3, options: ['pick', 'query'],
      description: 'pick: choose a dataset, measures and groupings. query: type the ShopifyQL yourself.' },
    { name: 'dataset', type: 'string', default: 'sessions', order: 4, options: DATASETS,
      description: 'What to read (FROM), e.g. sessions, sales, customers.' },
    { name: 'measures', type: 'array', order: 5,
      description: 'What to show (SHOW), e.g. sessions, online_store_visitors, conversion_rate; for sales total_sales, orders.' },
    { name: 'groupBy', type: 'array', order: 6,
      description: 'Split by (GROUP BY), e.g. referring_channel, session_device_type, product_title.' },
    { name: 'timeGrain', type: 'string', default: 'day', order: 7, options: GRAINS,
      description: 'One row per hour / day / week / month… (TIMESERIES). Empty: one total for the range.' },
    { name: 'shopifyql', type: 'string', order: 7.5, multiline: true,
      description: 'With report = query: the ShopifyQL to run, e.g. FROM sessions SHOW sessions TIMESERIES day SINCE -30d. ' +
        'Without a LIMIT it is read in pages of 1,000.' },
    { name: 'since', type: 'string', order: 8,
      description: 'First day (YYYY-MM-DD). Empty: the job\'s range, or Shopify\'s default.' },
    { name: 'until', type: 'string', order: 8.5,
      description: 'Last day, included (YYYY-MM-DD).' }
  ]).concat(common.LIMIT_INPUTS, common.TARGET_INPUTS),

  execute: async function(ctx) {
    var input = ctx.input || {};
    var rows = read(input, ctx.system);
    common.loggerOf(ctx.system)('Target: table "' + input.targetTable + '"', { phase: 'start', event: 'target', table: input.targetTable });
    return common.load(ctx, rows, 'shopify-analytics', 'This Shopify report');
  },

  // The rows alone, for the move action and samples (lib/move/readers.js).
  read: read,

  // For tests and previews.
  _buildQuery: buildQuery,
  _reportOf: reportOf
};
