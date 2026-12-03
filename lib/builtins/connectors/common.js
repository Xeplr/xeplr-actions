// What the service readers (Shopify, Google Sheets, Meta Ads) share — besides
// lib/apiCall.js (the call) and lib/uploader/toTable.js (the table).
//
// Every reader: a saved API connection, rows pulled page by page as an async
// generator, a log line per page, refused past maxRows, written to a table.

var apiCall = require('../../apiCall');
var toTable = require('../../uploader/toTable');

/** The inputs every reader takes first: the saved connection, filled on the server. */
function connectionInputs(what) {
  return [
    { name: 'connectionInfoId', type: 'string', required: true, order: 1, optionsFrom: 'apis', label: what + ' connection',
      description: 'A saved API connection to ' + what + ': its address and sign-in. Resolved on the server; the key never reaches the step.' },
    { name: 'connection', type: 'object', order: 2, system: true,
      description: 'Filled from the saved connection: { baseUrl, headers?, auth }.' }
  ];
}

/** The inputs every reader takes last: the row limit, and the target table. */
var LIMIT_INPUTS = [
  { name: 'maxRows', type: 'number', order: 9, group: 'Advanced',
    description: 'The most rows one run may load (the plan\'s limit, filled by the host). Past it, the run stops and says so. Empty = no limit.' },
  { name: 'window', type: 'object', order: 9.5, system: true,
    description: 'The run\'s date range from a job: { from, to }, from included, to not.' },
  { name: 'timeoutMs', type: 'number', default: 60000, order: 9.7, group: 'Advanced',
    description: 'How long to wait for one page.' }
];

function connectionOf(input, actionName) {
  var conn = input.connection || null;
  if (!conn) {
    throw apiCall.apiError(actionName + ': pick a saved connection (connectionInfoId).', input.connectionInfoId ? 'CONNECTION_NOT_FOUND' : 'CONNECTION_REQUIRED');
  }
  return conn;
}

/** A log that costs nothing when the caller wired none (system.log is optional). */
function loggerOf(system) {
  return function(text, facts) { if (system && typeof system.log === 'function') system.log(text, facts || {}); };
}

var DAY_MS = 24 * 60 * 60 * 1000;

function ymd(value) {
  if (!value) return null;
  var s = value instanceof Date ? value.toISOString() : String(value).trim();
  var m = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  if (m) return m[1];
  var d = new Date(s);
  if (isNaN(d)) throw apiCall.apiError('"' + value + '" is not a date (YYYY-MM-DD).', 'DATE_INVALID');
  return d.toISOString().slice(0, 10);
}

/**
 * The days to read, both ends included (what the services take):
 * typed since/until win; else a job's window { from, to } (to not included,
 * so the last day is the day before it). Nothing given = { since: null, until: null }.
 */
function dayRange(input) {
  var since = ymd(input.since);
  var until = ymd(input.until);
  var w = input.window;
  if (!since && w && w.from) since = ymd(w.from);
  if (!until && w && w.to) {
    var to = new Date(String(w.to).length <= 10 ? String(w.to) + 'T00:00:00Z' : String(w.to));
    // Half-open window: a "to" at midnight means up to the day before; any
    // later time on that day still includes that day.
    var lastDay = to.getUTCHours() || to.getUTCMinutes() || to.getUTCSeconds() || to.getUTCMilliseconds()
      ? to : new Date(to.getTime() - DAY_MS);
    until = lastDay.toISOString().slice(0, 10);
  }
  if (since && until && since > until) throw apiCall.apiError('The range starts (' + since + ') after it ends (' + until + ').', 'DATE_RANGE_INVALID');
  return { since: since, until: until };
}

function throwIfStopped(signal) {
  if (signal && signal.aborted) {
    var err = new Error('Stopped.');
    err.code = 'STOPPED';
    throw err;
  }
}

/** Write the reader's rows to the target, refused past maxRows. */
function load(ctx, rows, actionName, what) {
  var input = ctx.input || {};
  return toTable.writeRows(ctx, toTable.capRows(rows, input.maxRows, what), { actionName: actionName });
}

module.exports = {
  connectionInputs: connectionInputs,
  LIMIT_INPUTS: LIMIT_INPUTS,
  TARGET_INPUTS: toTable.TARGET_INPUTS,
  connectionOf: connectionOf,
  loggerOf: loggerOf,
  dayRange: dayRange,
  throwIfStopped: throwIfStopped,
  load: load
};
