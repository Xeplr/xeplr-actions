// A Google Sheet SHARED AS "ANYONE WITH THE LINK" — read with no connection.
//
// Google answers such a sheet on its query address (…/gviz/tq) to anyone, the
// same way a browser in a private window opens it. No key, no sign-in. The
// answer is JSON with each column's type, so numbers stay numbers and dates
// arrive as dates (not as "31/12/2026" text a database would misread).
//
// PAGES: `select * limit N offset M`, so a 700,000-row tab is read in pieces,
// and a run that wants only the rows added since the last one asks for them
// alone (afterRow): measured on a 158k-row sheet, 4 KB in 3 s against 27 MB
// for the whole tab.
//
// ROW NUMBERS here are the tab's data rows (1 = the first row under the
// header), as the query address counts them. A run reports the last one it
// read and a fingerprint of it (system.onSourceState), so the next run can
// check the rows above have not moved before it asks for the ones after.
//
// A known Google quirk: a cell whose value does not fit its column's type (a
// stray "`" in a date column) comes back empty. On the 158k-row test sheet
// that was one cell.

var crypto = require('crypto');
var common = require('./common');
var apiCall = require('../../apiCall');

var BASE = 'https://docs.google.com';
var FIRST_PAGE = 2000;      // small, so a sample answers quickly
var PAGE = 20000;

function linkError(message, code) { return apiCall.apiError(message, code); }

/** The spreadsheet id and the tab's gid from a link (…/d/<id>/edit#gid=123), or the id itself. */
function parseLink(value) {
  var s = String(value || '').trim();
  var m = /\/spreadsheets\/d\/([A-Za-z0-9_-]+)/.exec(s);
  var id = m ? m[1] : (/^[A-Za-z0-9_-]{20,}$/.test(s) ? s : null);
  if (!id) throw linkError('Give the sheet\'s link (https://docs.google.com/spreadsheets/d/…).', 'SHEET_REQUIRED');
  var g = /[#?&]gid=(\d+)/.exec(s);
  return { id: id, gid: g ? g[1] : null };
}

function baseOf(input) {
  // Tests point this at a local stand-in through the connection; a real run has none.
  var c = input.connection;
  return String((c && c.baseUrl) || BASE).replace(/\/+$/, '');
}

async function fetchText(url, opts) {
  var timeout = AbortSignal.timeout(opts.timeoutMs || 60000);
  var signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  var res;
  try {
    res = await fetch(url, { signal: signal, redirect: 'follow' });
  } catch (err) {
    if (opts.signal && opts.signal.aborted) common.throwIfStopped(opts.signal);
    if (timeout.aborted) throw linkError('Google did not answer within ' + Math.round((opts.timeoutMs || 60000) / 1000) + ' seconds.', 'SHEET_TIMEOUT');
    throw linkError('Could not reach Google: ' + err.message, 'SHEET_UNREACHABLE');
  }
  var text = await res.text();
  if (res.status === 404) throw linkError('There is no sheet at this link. Check the link is complete.', 'SHEET_NOT_FOUND');
  if (res.status === 401 || res.status === 403) throw notPublic();
  if (res.status >= 400) throw linkError('Google answered ' + res.status + ' for this sheet.', 'SHEET_FAILED');
  return text;
}

function notPublic() {
  return linkError('This sheet isn\'t shared as "Anyone with the link". In the sheet: Share → General access → Anyone with the link → Viewer.', 'SHEET_NOT_PUBLIC');
}

/** One answer of the query address: { cols, rows } or a refusal. */
function parseAnswer(text) {
  var start = text.indexOf('setResponse(');
  var end = text.lastIndexOf(')');
  // Not shared: Google sends its sign-in page instead of an answer.
  if (start === -1 || end <= start) throw notPublic();
  var body;
  try { body = JSON.parse(text.slice(start + 'setResponse('.length, end)); } catch (e) { throw notPublic(); }
  if (body.status === 'error') {
    var e0 = (body.errors || [])[0] || {};
    if (e0.reason === 'access_denied' || e0.reason === 'user_not_authenticated') throw notPublic();
    throw linkError('Google refused the read: ' + (e0.detailed_message || e0.message || e0.reason || 'unknown'), 'SHEET_FAILED');
  }
  var table = body.table || {};
  return { cols: table.cols || [], rows: table.rows || [] };
}

function pad(n) { return (n < 10 ? '0' : '') + n; }

/** A cell as the column's type says: numbers and booleans as they are, dates as ISO text. */
function cellValue(cell, col) {
  if (!cell || cell.v === null || cell.v === undefined || cell.v === '') return null;
  var v = cell.v;
  var type = col && col.type;
  if ((type === 'date' || type === 'datetime') && typeof v === 'string') {
    var m = /^Date\((\d+),(\d+),(\d+)(?:,(\d+),(\d+),(\d+)(?:,(\d+))?)?\)$/.exec(v);
    if (!m) return v;
    var day = m[1] + '-' + pad(Number(m[2]) + 1) + '-' + pad(Number(m[3]));
    if (type === 'date' || m[4] === undefined) return day;
    return day + ' ' + pad(Number(m[4])) + ':' + pad(Number(m[5])) + ':' + pad(Number(m[6]));
  }
  if (type === 'timeofday' && Array.isArray(v)) return pad(v[0] || 0) + ':' + pad(v[1] || 0) + ':' + pad(v[2] || 0);
  return v;
}

/** The fingerprint of one row: its values as read. Same row, same text → same fingerprint. */
function fingerprintOf(cells) {
  return crypto.createHash('sha1').update(JSON.stringify(cells.map(function(c) { return c && c.v !== undefined ? c.v : null; }))).digest('hex');
}

function queryUrl(input, link, tq) {
  var q = new URLSearchParams({ tqx: 'out:json', headers: '1', tq: tq });
  var tab = String(input.sheet || '').trim();
  if (tab) q.set('sheet', tab);
  else if (link.gid) q.set('gid', link.gid);
  return baseOf(input) + '/spreadsheets/d/' + encodeURIComponent(link.id) + '/gviz/tq?' + q.toString();
}

async function page(input, link, limit, offset, opts) {
  return parseAnswer(await fetchText(queryUrl(input, link, 'select * limit ' + limit + ' offset ' + offset), opts));
}

/** The column names from the header labels: blanks named, repeats numbered, unnamed trailing columns left out. */
function columnsOf(cols, headerNames) {
  var labels = cols.map(function(c) { return c.label || ''; });
  var used = labels.length;
  while (used > 0 && !String(labels[used - 1]).trim()) used--;
  return headerNames(labels, used);
}

/**
 * Every row of the tab (or those after `input.afterRow`), page by page.
 * Reports { lastRow, check } through system.onSourceState once the read ends.
 */
async function* readLink(input, opts, log, onState, headerNames) {
  var link = parseLink(input.spreadsheet);
  var after = Math.max(0, Math.floor(Number(input.afterRow) || 0));
  var offset = after;
  var size = FIRST_PAGE;
  var columns = null;
  var lastRow = after;
  var check = input.lastRowCheck || null;
  log('Sheet (shared by link): ' + link.id + (input.sheet ? ', tab "' + input.sheet + '"' : link.gid ? ', tab gid ' + link.gid : ', first tab') +
    (after ? ' — rows after ' + after + ' only' : ''),
    { phase: 'start', event: 'source', service: 'google-sheets', byLink: true, afterRow: after });
  for (var n = 1; ; n++) {
    common.throwIfStopped(opts.signal);
    var got = await page(input, link, size, offset, opts);
    if (!columns) {
      columns = columnsOf(got.cols, headerNames);
      if (!columns.length) throw linkError('The first row of the tab should hold the column names, and it is empty.', 'HEADER_EMPTY');
      log('Columns: ' + columns.join(', '), { phase: 'start', event: 'columns', count: columns.length });
    }
    var kept = 0;
    for (var r = 0; r < got.rows.length; r++) {
      var cells = (got.rows[r] && got.rows[r].c) || [];
      var row = {};
      var any = false;
      for (var c = 0; c < columns.length; c++) {
        var v = cellValue(cells[c], got.cols[c]);
        if (v !== null) any = true;
        row[columns[c]] = v;
      }
      lastRow = offset + r + 1;
      check = fingerprintOf(cells);
      if (!any) continue;
      kept++;
      yield row;
    }
    log('Rows ' + (offset + 1) + '–' + (offset + got.rows.length) + ': ' + kept + ' with values',
      { phase: 'read', event: 'page', page: n, rows: kept });
    offset += got.rows.length;
    if (got.rows.length < size) break;
    size = PAGE;
  }
  if (onState) onState({ lastRow: lastRow, check: check });
}

/** The fingerprint of data row `n` (1 = first under the header), or null when the tab has no such row. */
async function rowCheck(input, n, opts) {
  var link = parseLink(input.spreadsheet);
  var got = await page(input, link, 1, Math.max(0, n - 1), opts);
  var first = got.rows[0];
  return first ? fingerprintOf(first.c || []) : null;
}

/** The tabs' names, from the sheet's public view. null when the page does not list them. */
async function tabs(input, opts) {
  var link = parseLink(input.spreadsheet);
  var html = await fetchText(baseOf(input) + '/spreadsheets/d/' + encodeURIComponent(link.id) + '/htmlview', opts);
  var names = [];
  var re = /items\.push\(\{name: "((?:[^"\\]|\\.)*)"/g;
  var m;
  while ((m = re.exec(html))) {
    try { names.push(JSON.parse('"' + m[1].replace(/\\x([0-9a-fA-F]{2})/g, '\\u00$1') + '"')); } catch (e) { /* an odd name: left out */ }
  }
  if (!names.length && /accounts\.google\.com|ServiceLogin/.test(html)) throw notPublic();
  return names.length ? names : null;
}

module.exports = {
  readLink: readLink,
  rowCheck: rowCheck,
  tabs: tabs,
  BASE: BASE,
  // For tests.
  _parseLink: parseLink,
  _parseAnswer: parseAnswer,
  _cellValue: cellValue,
  _fingerprintOf: fingerprintOf
};
