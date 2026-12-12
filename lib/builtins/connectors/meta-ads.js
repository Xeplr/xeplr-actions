// meta-ads action — Meta (Facebook / Instagram) ad results into a table.
//
// The Marketing API's Insights: per ad account, at a level (account, campaign,
// ad set, ad), the measures picked (spend, impressions, clicks, …), split by
// breakdowns (age, country, platform, …), one row per day or one total.
//
// THE CONNECTION is a saved API connection:
//   baseUrl  https://graph.facebook.com/v<version>     (the version lives here, not in code)
//   auth     { type: 'bearer', token: '<a system user token with ads_read>' }
//
// ALWAYS A BACKGROUND REPORT (async): POST …/insights starts it, its status is
// asked every few seconds (logged with its percent), then its rows are read
// page by page (paging.next). One way for every size: the direct call refuses
// big ranges.
//
// VALUES: Meta sends numbers as text; they are made numbers, except ids
// (*_id), which stay text. List measures (actions, action_values,
// cost_per_action_type, …: [{ action_type, value }]) become one column per
// type: actions__link_click, actions__purchase.
//
// RATE LIMITS (error codes 4, 17, 613, 80000–80014) wait and try again.
//
// WHAT A ROW IS (`rows`):
//   results    (default) the Insights report above: a row per level × split × day
//   actions    a row per ad, day and action type: its count (`actions`) and
//              value (`action_value`) — one table however many kinds of action
//   campaigns, adsets, ads
//              the account's campaigns / ad sets / ads as they are now: names,
//              status, objective, budgets (in the account currency's minor
//              unit, as Meta sends them), dates. No date range: read whole.

var apiCall = require('../../apiCall');
var common = require('./common');

var LEVELS = ['account', 'campaign', 'adset', 'ad'];
var ROWS = ['results', 'actions', 'campaigns', 'adsets', 'ads'];
// What each structure table reads, and the name its id is given.
var STRUCTURE = {
  campaigns: { idAs: 'campaign_id', fields: ['id', 'name', 'status', 'effective_status', 'objective', 'buying_type',
    'daily_budget', 'lifetime_budget', 'budget_remaining', 'spend_cap', 'start_time', 'stop_time', 'created_time', 'updated_time'] },
  adsets: { idAs: 'adset_id', fields: ['id', 'name', 'campaign_id', 'status', 'effective_status', 'optimization_goal',
    'billing_event', 'bid_strategy', 'daily_budget', 'lifetime_budget', 'budget_remaining', 'start_time', 'end_time',
    'created_time', 'updated_time'] },
  ads: { idAs: 'ad_id', fields: ['id', 'name', 'campaign_id', 'adset_id', 'status', 'effective_status', 'created_time', 'updated_time'] }
};
var INCREMENTS = ['1', '7', 'monthly', 'all_days'];
var DEFAULT_FIELDS = ['spend', 'impressions', 'reach', 'clicks', 'ctr', 'cpc', 'cpm'];
var LEVEL_FIELDS = {
  account: ['account_id', 'account_name'],
  campaign: ['account_id', 'campaign_id', 'campaign_name'],
  adset: ['account_id', 'campaign_id', 'campaign_name', 'adset_id', 'adset_name'],
  ad: ['account_id', 'campaign_id', 'campaign_name', 'adset_id', 'adset_name', 'ad_id', 'ad_name']
};
var PAGE = 500;
var POLL_MS = 3000;
var MAX_WAIT_MS = 30 * 60 * 1000;
var RATE_CODES = [4, 17, 32, 613];
var NAME = /^[a-z][a-z0-9_]*$/;

function metaError(message, code, extra) { return apiCall.apiError(message, code, extra); }

function list(value, what) {
  var out = (Array.isArray(value) ? value : String(value || '').split(','))
    .map(function(v) { return String(v || '').trim(); }).filter(Boolean);
  out.forEach(function(n) {
    if (!NAME.test(n)) throw metaError('"' + n + '" is not a ' + what + ' name (lower case, digits and _).', 'NAME_INVALID');
  });
  return out;
}

function accountsOf(value) {
  var ids = (Array.isArray(value) ? value : String(value || '').split(','))
    .map(function(v) { return String(v || '').trim().replace(/^act_/, ''); }).filter(Boolean);
  if (!ids.length) throw metaError('Give at least one ad account id (act_… or its number).', 'ACCOUNT_REQUIRED');
  ids.forEach(function(id) { if (!/^\d+$/.test(id)) throw metaError('"' + id + '" is not an ad account id.', 'ACCOUNT_INVALID'); });
  return ids;
}

function isRateLimit(err) {
  var e = err && err.body && err.body.error;
  var code = e && Number(e.code);
  return Boolean(code) && (RATE_CODES.indexOf(code) !== -1 || (code >= 80000 && code <= 80014));
}

function refusal(err) {
  var e = err && err.body && err.body.error;
  if (!e) return err;
  var why = e.error_user_msg || e.message || 'refused';
  if (Number(e.code) === 190) return metaError('Meta refused the token: ' + why + ' Make a new one and save it in the connection.', 'META_TOKEN', { status: err.status });
  if (Number(e.code) === 10 || Number(e.code) === 200) return metaError('Meta refused: ' + why + ' The token needs ads_read on this ad account.', 'META_PERMISSION', { status: err.status });
  return metaError('Meta answered: ' + why, 'META_' + (e.code || 'ERROR'), { status: err.status });
}

/** A call that waits out Meta's rate limits (a few minutes at most), and says Meta's own reason when refused. */
async function metaCall(conn, call, opts, log) {
  for (var wait = 0; ; wait++) {
    common.throwIfStopped(opts.signal);
    try {
      return await apiCall.json(conn, call, opts);
    } catch (err) {
      if (isRateLimit(err) && wait < 6) {
        var ms = 30000 * (wait + 1);
        log('Meta\'s rate limit: waiting ' + ms / 1000 + ' s, then the same call again', { phase: 'read', event: 'throttled', waitMs: ms });
        await apiCall.sleep(ms, opts.signal);
        continue;
      }
      throw refusal(err);
    }
  }
}

function plainValue(key, value) {
  if (typeof value !== 'string') return value;
  if (key === 'id' || /_id$/.test(key)) return value;
  if (value.trim() !== '' && /^-?\d+(\.\d+)?(e[+-]?\d+)?$/i.test(value)) return Number(value);
  return value;
}

/** One Meta row as a flat row: list measures as a column per type. */
function flatRow(r) {
  var row = {};
  Object.keys(r).forEach(function(k) {
    var v = r[k];
    if (Array.isArray(v)) {
      v.forEach(function(item) {
        if (!item || typeof item !== 'object') return;
        var type = item.action_type || item.type || item.name;
        if (!type) return;
        row[k + '__' + String(type).replace(/[^A-Za-z0-9_]+/g, '_')] = plainValue(k, item.value);
      });
    } else if (v && typeof v === 'object') {
      row[k] = JSON.stringify(v);
    } else {
      row[k] = plainValue(k, v);
    }
  });
  return row;
}

/** Start the background report for one account and wait until it is done; its id. */
async function runReport(conn, account, params, opts, log) {
  var started = await metaCall(conn, { method: 'POST', path: '/act_' + account + '/insights', body: params, bodyType: 'form' }, opts, log);
  var runId = started && started.report_run_id;
  if (!runId) throw metaError('Meta did not start the report for act_' + account + '.', 'META_NO_REPORT');
  var t0 = Date.now();
  var lastPct = -1;
  for (;;) {
    await apiCall.sleep(POLL_MS, opts.signal);
    common.throwIfStopped(opts.signal);
    var st = await metaCall(conn, { path: '/' + runId, query: { fields: 'async_status,async_percent_completion' } }, opts, log);
    var status = st && st.async_status;
    var pct = Number(st && st.async_percent_completion) || 0;
    if (pct !== lastPct) {
      log('act_' + account + ': report ' + pct + '% (' + status + ')', { phase: 'read', event: 'report_progress', account: account, percent: pct });
      lastPct = pct;
    }
    if (status === 'Job Completed') return runId;
    if (status === 'Job Failed' || status === 'Job Skipped') throw metaError('Meta could not make the report for act_' + account + ' (' + status + '). Try a shorter range or fewer breakdowns.', 'META_REPORT_FAILED');
    if (Date.now() - t0 > MAX_WAIT_MS) throw metaError('Meta\'s report for act_' + account + ' was not ready within 30 minutes.', 'META_REPORT_SLOW');
  }
}

/** Insights rows as a row per action: { ids, date_start, action_type, actions, action_value }. */
function actionRows(r) {
  var values = {};
  (Array.isArray(r.action_values) ? r.action_values : []).forEach(function(a) {
    if (a && a.action_type) values[a.action_type] = plainValue('value', a.value);
  });
  var keep = {};
  ['account_id', 'campaign_id', 'adset_id', 'ad_id', 'date_start', 'date_stop'].forEach(function(k) { if (r[k] !== undefined) keep[k] = r[k]; });
  return (Array.isArray(r.actions) ? r.actions : []).filter(function(a) { return a && a.action_type; }).map(function(a) {
    return Object.assign({}, keep, { action_type: a.action_type, actions: plainValue('value', a.value),
      action_value: values[a.action_type] === undefined ? null : values[a.action_type] });
  });
}

/** One account's campaigns, ad sets or ads, page by page. */
async function* readStructure(conn, rows, input, opts, log) {
  var accounts = accountsOf(input.adAccountIds);
  var what = STRUCTURE[rows];
  log('Reading ' + rows + ' of ' + accounts.length + ' ad account' + (accounts.length === 1 ? '' : 's'),
    { phase: 'start', event: 'structure', rows: rows });
  for (var a = 0; a < accounts.length; a++) {
    var call = { path: '/act_' + accounts[a] + '/' + rows, query: { fields: what.fields.join(','), limit: PAGE } };
    for (var page = 1; ; page++) {
      var got = await metaCall(conn, call, opts, log);
      var data = (got && got.data) || [];
      log('act_' + accounts[a] + ', ' + rows + ' page ' + page + ': ' + data.length + ' rows', { phase: 'read', event: 'page', account: accounts[a], page: page, rows: data.length });
      for (var i = 0; i < data.length; i++) {
        var r = flatRow(data[i]);
        var row = { account_id: accounts[a] };
        row[what.idAs] = r.id;
        Object.keys(r).forEach(function(k) { if (k !== 'id') row[k] = r[k]; });
        yield row;
      }
      var next = got && got.paging && got.paging.next;
      if (!next || !data.length) break;
      call = { path: next };
    }
  }
}

async function* readAccounts(conn, input, opts, log) {
  var rows = String(input.rows || 'results');
  if (ROWS.indexOf(rows) === -1) throw metaError('"' + rows + '" is not what a row can be. Rows: ' + ROWS.join(', ') + '.', 'ROWS_INVALID');
  if (STRUCTURE[rows]) { yield* readStructure(conn, rows, input, opts, log); return; }
  var accounts = accountsOf(input.adAccountIds);
  var level = String(input.level || 'campaign');
  if (LEVELS.indexOf(level) === -1) throw metaError('"' + level + '" is not a level. Levels: ' + LEVELS.join(', ') + '.', 'LEVEL_INVALID');
  var picked = list(input.fields, 'measure');
  // A row per action reads the actions and their values at the ad, whatever else was picked.
  if (rows === 'actions') { level = 'ad'; picked = ['actions', 'action_values']; }
  var fields = LEVEL_FIELDS[level].concat(picked.length ? picked : DEFAULT_FIELDS)
    .filter(function(f, i, all) { return all.indexOf(f) === i; });
  var breakdowns = list(input.breakdowns, 'breakdown');
  var increment = String(input.timeIncrement || '1');
  if (INCREMENTS.indexOf(increment) === -1) throw metaError('"' + increment + '" is not a time split. Splits: 1 (a day), 7, monthly, all_days.', 'INCREMENT_INVALID');
  var range = common.dayRange(input);

  var params = { level: level, fields: fields.join(','), time_increment: increment };
  if (breakdowns.length) params.breakdowns = breakdowns.join(',');
  if (range.since || range.until) {
    if (!range.since || !range.until) throw metaError('Give both the first and the last day, or neither (Meta then reads the last 30 days).', 'DATE_RANGE_INVALID');
    params.time_range = JSON.stringify({ since: range.since, until: range.until });
  } else {
    params.date_preset = 'last_30d';
  }
  log('Report: level ' + level + ', measures ' + fields.join(', ') + (breakdowns.length ? ', by ' + breakdowns.join(', ') : '') +
    ', ' + (range.since ? range.since + ' to ' + range.until : 'the last 30 days') + ', split ' + increment,
    { phase: 'start', event: 'report', level: level, fields: fields, breakdowns: breakdowns, since: range.since, until: range.until });

  for (var a = 0; a < accounts.length; a++) {
    var runId = await runReport(conn, accounts[a], params, opts, log);
    var call = { path: '/' + runId + '/insights', query: { limit: PAGE } };
    for (var page = 1; ; page++) {
      var got = await metaCall(conn, call, opts, log);
      var data = (got && got.data) || [];
      log('act_' + accounts[a] + ', page ' + page + ': ' + data.length + ' rows', { phase: 'read', event: 'page', account: accounts[a], page: page, rows: data.length });
      for (var i = 0; i < data.length; i++) {
        if (rows === 'actions') { var each = actionRows(data[i]); for (var j = 0; j < each.length; j++) yield each[j]; }
        else yield flatRow(data[i]);
      }
      var next = got && got.paging && got.paging.next;
      if (!next || !data.length) break;
      // paging.next is a whole address on the connection's own host (checked by apiCall).
      call = { path: next };
    }
  }
}

/** The report's rows as an async iterable: input = the source settings + connection. */
function read(input, system) {
  var log = common.loggerOf(system);
  var conn = common.connectionOf(input, 'meta-ads');
  var opts = { timeoutMs: input.timeoutMs || 60000, signal: system && system.signal };
  log('Meta: ' + (conn.baseUrl || ''), { phase: 'start', event: 'source', service: 'meta-ads' });
  return readAccounts(conn, input, opts, log);
}

module.exports = {
  name: 'meta-ads',
  description: 'Read Meta (Facebook / Instagram) ad results — spend, impressions, clicks… by account, campaign, ad set or ad, ' +
               'per day — and load the rows into a table.',
  requires: [],
  inputSchema: common.connectionInputs('Meta').concat([
    { name: 'adAccountIds', type: 'array', required: true, order: 3, label: 'Ad accounts',
      description: 'The ad account ids (act_123… or 123…). Each is read in turn into the same table.' },
    { name: 'rows', type: 'string', default: 'results', order: 3.5, options: ROWS, label: 'A row is',
      description: 'results: the measures by level, split and day. actions: a row per ad, day and action (count and value). ' +
        'campaigns / adsets / ads: the account\'s campaigns, ad sets or ads as they are now.' },
    { name: 'level', type: 'string', default: 'campaign', order: 4, options: LEVELS,
      description: 'One row per account, campaign, ad set or ad.' },
    // `choices`: ticks in a form (not `options`, which a list could never match).
    { name: 'fields', type: 'array', order: 5, label: 'Measures',
      choices: ['spend', 'impressions', 'reach', 'frequency', 'clicks', 'unique_clicks', 'inline_link_clicks', 'ctr', 'cpc', 'cpm', 'cpp',
        'actions', 'action_values', 'conversions', 'cost_per_action_type', 'purchase_roas', 'video_p25_watched_actions'],
      description: 'What to read, e.g. spend, impressions, reach, clicks, ctr, cpc, cpm, actions, action_values, purchase_roas. ' +
        'Empty: ' + DEFAULT_FIELDS.join(', ') + '.' },
    { name: 'breakdowns', type: 'array', order: 6, label: 'Split by',
      choices: ['age', 'gender', 'country', 'region', 'dma', 'publisher_platform', 'platform_position', 'device_platform', 'impression_device'],
      description: 'Split by, e.g. age, gender, country, region, publisher_platform, platform_position, device_platform.' },
    { name: 'timeIncrement', type: 'string', default: '1', order: 7, options: INCREMENTS, label: 'Rows per',
      description: '1 = a row per day; 7 = per week; monthly; all_days = one total for the range.' },
    { name: 'since', type: 'string', order: 8,
      description: 'First day (YYYY-MM-DD). Empty: the job\'s range, else the last 30 days.' },
    { name: 'until', type: 'string', order: 8.5,
      description: 'Last day, included (YYYY-MM-DD).' }
  ]).concat(common.LIMIT_INPUTS, common.TARGET_INPUTS),

  execute: async function(ctx) {
    var input = ctx.input || {};
    var rows = read(input, ctx.system);
    common.loggerOf(ctx.system)('Target: table "' + input.targetTable + '"', { phase: 'start', event: 'target', table: input.targetTable });
    return common.load(ctx, rows, 'meta-ads', 'This Meta report');
  },

  // The rows alone, for the move action and samples (lib/move/readers.js).
  read: read,

  // For tests.
  _flatRow: flatRow,
  _actionRows: actionRows,
  ROWS: ROWS,
  _accountsOf: accountsOf
};
