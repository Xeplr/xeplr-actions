// google-analytics action — a Google Analytics 4 property's report into a table.
//
// The GA4 Data API's runReport: the dimensions and metrics picked (date,
// sessionSource… / sessions, totalUsers…), over a date range, read in pages of
// 10,000 rows in a fixed order (so pages neither repeat nor skip a row).
//
// THE CONNECTION is a saved API connection:
//   baseUrl     https://analyticsdata.googleapis.com/v1beta
//   auth        { type: 'serviceAccount', key: '<the key file Google gave>',
//                 scope: 'https://www.googleapis.com/auth/analytics.readonly' }
//               — the key's client_email added as a Viewer on the property
//   propertyId  the GA4 property (Admin → Property details: 123456789)
//               — or given as the `propertyId` input
//
// VALUES: metrics are numbers; `date` (20261210) becomes 2026-12-10, so it
// loads as a date; every other dimension stays text ("(not set)" included).
//
// LIMITS Google sets: at most 10 metrics and 9 dimensions in one report.
// Quota answers (429) wait and try again (apiCall).

var apiCall = require('../../apiCall');
var common = require('./common');

var PAGE = 10000;
var MAX_METRICS = 10;
var MAX_DIMENSIONS = 9;
var NAME = /^[A-Za-z][A-Za-z0-9_:]*$/;
var NUMBER_TYPES = /^TYPE_(INTEGER|FLOAT|SECONDS|MILLISECONDS|MINUTES|HOURS|STANDARD|CURRENCY|FEET|MILES|METERS|KILOMETERS)$/;

function gaError(message, code, extra) { return apiCall.apiError(message, code, extra); }

function names(value, what, max) {
  var out = (Array.isArray(value) ? value : String(value || '').split(','))
    .map(function(v) { return String(v || '').trim(); }).filter(Boolean)
    .filter(function(v, i, all) { return all.indexOf(v) === i; });
  out.forEach(function(n) {
    // Google's own names only (sessions, sessionSource, customEvent:plan): never more request text.
    if (!NAME.test(n)) throw gaError('"' + n + '" is not a ' + what + ' name.', 'NAME_INVALID');
  });
  if (out.length > max) throw gaError('Google takes at most ' + max + ' ' + what + 's in one report; ' + out.length + ' were picked.', 'TOO_MANY_' + what.toUpperCase() + 'S');
  return out;
}

function propertyOf(input, conn) {
  var raw = String(input.propertyId || conn.propertyId || '').trim().replace(/^properties\//, '');
  if (!raw) throw gaError('Give the Google Analytics property (Admin → Property details: a number like 123456789).', 'PROPERTY_REQUIRED');
  if (!/^\d+$/.test(raw)) {
    throw gaError('"' + raw + '" is not a property id: it is the number in Admin → Property details' +
      (/^G-/i.test(raw) ? ', not the G-… measurement id.' : '.'), 'PROPERTY_INVALID');
  }
  return raw;
}

/** The report request, a page at a time: the same order every page. */
function requestOf(input, range) {
  var metrics = names(input.metrics, 'metric', MAX_METRICS);
  if (!metrics.length) throw gaError('Pick at least one metric (e.g. sessions).', 'METRICS_REQUIRED');
  var dimensions = names(input.dimensions, 'dimension', MAX_DIMENSIONS);
  var since = range.since || '30daysAgo';
  var until = range.until || 'today';
  if (range.since && !range.until) until = 'today';
  return {
    dateRanges: [{ startDate: since, endDate: until }],
    dimensions: dimensions.map(function(n) { return { name: n }; }),
    metrics: metrics.map(function(n) { return { name: n }; }),
    orderBys: dimensions.map(function(n) { return { dimension: { dimensionName: n } }; }),
    keepEmptyRows: false,
    limit: PAGE
  };
}

/** Google's refusal, in words that say what to do. */
function refusal(err, propertyId) {
  var e = err && err.body && err.body.error;
  if (!e) return err;
  var why = e.message || 'refused';
  if (e.status === 'PERMISSION_DENIED' && /has not been used|is disabled|SERVICE_DISABLED/i.test(why)) {
    return gaError('Google Analytics Data API is off in the key\'s Google Cloud project: turn it on in APIs & Services → Library, then try again.', 'GA_API_DISABLED', { status: err.status });
  }
  if (e.status === 'PERMISSION_DENIED') {
    return gaError('Google refused property ' + propertyId + ': add the key\'s client_email as a Viewer in Analytics → Admin → Property access management.', 'GA_PERMISSION', { status: err.status });
  }
  if (e.status === 'INVALID_ARGUMENT') return gaError('Google could not read the report: ' + why, 'GA_INVALID', { status: err.status });
  if (e.status === 'RESOURCE_EXHAUSTED') return gaError('Google\'s quota for this property is used up for now: ' + why, 'GA_QUOTA', { status: err.status });
  return gaError('Google answered: ' + why, 'GA_' + (e.status || 'ERROR'), { status: err.status });
}

function valueOf(name, value, type) {
  if (value === null || value === undefined) return null;
  if (name === 'date' && /^\d{8}$/.test(value)) return value.slice(0, 4) + '-' + value.slice(4, 6) + '-' + value.slice(6, 8);
  if (type && NUMBER_TYPES.test(type) && value !== '' && !isNaN(Number(value))) return Number(value);
  return value;
}

/** One answer's rows as plain rows: { <dimension>: text, <metric>: number }. */
function rowsOf(answer) {
  var dims = (answer.dimensionHeaders || []).map(function(h) { return h.name; });
  var mets = (answer.metricHeaders || []).map(function(h) { return { name: h.name, type: h.type }; });
  return (answer.rows || []).map(function(r) {
    var row = {};
    dims.forEach(function(n, i) { row[n] = valueOf(n, r.dimensionValues && r.dimensionValues[i] ? r.dimensionValues[i].value : null, 'TYPE_STRING'); });
    mets.forEach(function(m, i) { row[m.name] = valueOf(m.name, r.metricValues && r.metricValues[i] ? r.metricValues[i].value : null, m.type); });
    return row;
  });
}

async function* readReport(conn, propertyId, request, opts, log) {
  var offset = 0;
  for (var page = 1; ; page++) {
    common.throwIfStopped(opts.signal);
    var body = Object.assign({}, request, { offset: offset });
    var answer;
    try {
      answer = await apiCall.json(conn, { method: 'POST', path: '/properties/' + propertyId + ':runReport', body: body }, opts);
    } catch (err) {
      throw refusal(err, propertyId);
    }
    var rows = rowsOf(answer || {});
    var total = Number(answer && answer.rowCount) || 0;
    log('Page ' + page + ': ' + rows.length + ' rows' + (total ? ' of ' + total : ''), { phase: 'read', event: 'page', page: page, rows: rows.length, total: total });
    for (var i = 0; i < rows.length; i++) yield rows[i];
    offset += rows.length;
    if (!rows.length || offset >= total) return;
  }
}

/** The report's rows as an async iterable: input = the source settings + connection. */
function read(input, system) {
  var log = common.loggerOf(system);
  var conn = common.connectionOf(input, 'google-analytics');
  var propertyId = propertyOf(input, conn);
  var request = requestOf(input, common.dayRange(input));
  var opts = { timeoutMs: input.timeoutMs || 60000, signal: system && system.signal };
  log('Google Analytics: property ' + propertyId + ', ' + request.dimensions.map(function(d) { return d.name; }).join(', ') +
    ' × ' + request.metrics.map(function(m) { return m.name; }).join(', ') + ', ' + request.dateRanges[0].startDate + ' to ' + request.dateRanges[0].endDate,
    { phase: 'start', event: 'report', service: 'google-analytics', propertyId: propertyId });
  return readReport(conn, propertyId, request, opts, log);
}

module.exports = {
  name: 'google-analytics',
  description: 'Read a Google Analytics 4 property\'s report — sessions, users, sources, pages, events, ecommerce… by day — and load the rows into a table.',
  requires: [],
  inputSchema: common.connectionInputs('Google Analytics').concat([
    { name: 'propertyId', type: 'string', order: 3, label: 'Property',
      description: 'The GA4 property id (Admin → Property details: a number). Empty: the connection\'s own.' },
    { name: 'dimensions', type: 'array', order: 4, label: 'Split by',
      choices: ['date', 'sessionSource', 'sessionMedium', 'sessionCampaignName', 'sessionDefaultChannelGroup', 'landingPage', 'pagePath',
        'pageTitle', 'deviceCategory', 'operatingSystem', 'browser', 'country', 'region', 'city', 'eventName', 'itemName', 'itemId'],
      description: 'Google\'s dimension names, at most 9 (date first for a table by day).' },
    { name: 'metrics', type: 'array', order: 5, required: true, label: 'Measures',
      choices: ['sessions', 'totalUsers', 'newUsers', 'activeUsers', 'engagedSessions', 'engagementRate', 'averageSessionDuration',
        'bounceRate', 'screenPageViews', 'eventCount', 'keyEvents', 'transactions', 'purchaseRevenue', 'totalRevenue'],
      description: 'Google\'s metric names, at most 10.' },
    { name: 'since', type: 'string', order: 6, description: 'First day (YYYY-MM-DD). Empty: the job\'s range, else the last 30 days.' },
    { name: 'until', type: 'string', order: 6.5, description: 'Last day, included (YYYY-MM-DD).' }
  ]).concat(common.LIMIT_INPUTS, common.TARGET_INPUTS),

  execute: async function(ctx) {
    var input = ctx.input || {};
    var rows = read(input, ctx.system);
    common.loggerOf(ctx.system)('Target: table "' + input.targetTable + '"', { phase: 'start', event: 'target', table: input.targetTable });
    return common.load(ctx, rows, 'google-analytics', 'This Google Analytics report');
  },

  read: read,

  // For tests.
  _requestOf: requestOf,
  _rowsOf: rowsOf,
  _propertyOf: propertyOf,
  _refusal: refusal
};
