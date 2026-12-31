// google-sheets action — one tab of a Google Sheet into a table.
//
// Reads with the Sheets API v4 (values.get), the header row naming the
// columns. Pages of 10,000 rows, so a big sheet is never one answer.
//
// THE CONNECTION is a saved API connection:
//   baseUrl  https://sheets.googleapis.com/v4
//   auth     { type: 'serviceAccount', key: '<the key file Google gave>',
//              scope: 'https://www.googleapis.com/auth/spreadsheets.readonly' }
//            — share the sheet with the key's client_email; or
//            { type: 'oauth2', grant: 'authorization_code', tokenUrl: 'https://oauth2.googleapis.com/token',
//              clientId, clientSecret, refreshToken }
//            — a person signed in with Google once (the host keeps the refresh token).
//
// VALUES are read unformatted (numbers as numbers, TRUE/FALSE as booleans).
// DATES: Google keeps them as day numbers; the columns the sheet formats as a
// date, a time or a date-time (asked once, from the first data row) are turned
// into ISO text, so they load as dates and not as numbers.
//
// Empty rows are skipped; blank header cells are named column_<n>; a repeated
// header gets _2, _3.
//
// NO CONNECTION: a sheet shared as "Anyone with the link" is read by its link
// alone (google-sheets-link.js) — no key, no sign-in.
//
// ONLY THE NEW ROWS: `afterRow` = how many data rows a run already brought
// (1 = the first row under the header); the read starts after it. Each read
// ends by telling system.onSourceState({ lastRow, check }) — the last data row
// it read and a fingerprint of that row — and `rowCheck(input, n)` gives row
// n's fingerprint, so a host can see the rows above have not moved (inserted,
// deleted, sorted) before it asks for only the ones after.

var apiCall = require('../../apiCall');
var common = require('./common');
var byLink = require('./google-sheets-link');
var crypto = require('crypto');

var PAGE = 10000;
var SHEET_EPOCH_MS = Date.UTC(1899, 11, 30);   // day 0 in Google Sheets (and Excel)
var DAY_MS = 24 * 60 * 60 * 1000;

function sheetError(message, code, extra) { return apiCall.apiError(message, code, extra); }

/** The spreadsheet id from a link (…/spreadsheets/d/<id>/edit) or the id itself. */
function spreadsheetIdOf(value) {
  var s = String(value || '').trim();
  var m = /\/spreadsheets\/d\/([A-Za-z0-9_-]+)/.exec(s);
  if (m) return m[1];
  if (/^[A-Za-z0-9_-]{20,}$/.test(s)) return s;
  throw sheetError('Give the sheet\'s link (https://docs.google.com/spreadsheets/d/…) or its id.', 'SHEET_REQUIRED');
}

/** 1 → A, 27 → AA. */
function columnLetter(n) {
  var s = '';
  while (n > 0) { var r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

/** A tab name as A1 notation wants it: quoted, quotes doubled. */
function quoted(tab) { return "'" + String(tab).replace(/'/g, "''") + "'"; }

/** Header cells as column names: blanks named, repeats numbered. */
function headerNames(cells, width) {
  var seen = {};
  var out = [];
  for (var i = 0; i < width; i++) {
    var raw = cells[i] === undefined || cells[i] === null ? '' : String(cells[i]).trim();
    var name = raw || 'column_' + (i + 1);
    var base = name;
    var n = 1;
    while (seen[name.toLowerCase()]) { n++; name = base + '_' + n; }
    seen[name.toLowerCase()] = true;
    out.push(name);
  }
  return out;
}

/** A sheet day number as ISO text: a date, a time or both, as the column is formatted. */
function fromSerial(value, kind) {
  if (typeof value !== 'number' || !isFinite(value)) return value;
  var iso = new Date(SHEET_EPOCH_MS + Math.round(value * DAY_MS)).toISOString();
  if (kind === 'DATE') return iso.slice(0, 10);
  if (kind === 'TIME') return iso.slice(11, 19);
  return iso.slice(0, 19).replace('T', ' ');
}

async function tabOf(conn, id, tab, opts) {
  var meta = await apiCall.json(conn, { path: '/spreadsheets/' + id, query: {
    fields: 'properties.title,sheets.properties(title,gridProperties(rowCount,columnCount))'
  } }, opts);
  var tabs = ((meta && meta.sheets) || []).map(function(s) { return s.properties || {}; });
  if (!tabs.length) throw sheetError('The sheet has no tabs.', 'SHEET_EMPTY');
  var wanted = String(tab || '').trim();
  var found = wanted ? tabs.filter(function(t) { return t.title === wanted; })[0] : tabs[0];
  if (!found) {
    throw sheetError('The sheet has no tab "' + wanted + '". Its tabs: ' + tabs.map(function(t) { return t.title; }).join(', ') + '.', 'TAB_NOT_FOUND');
  }
  var g = found.gridProperties || {};
  return { title: found.title, sheetTitle: meta.properties && meta.properties.title, rowCount: g.rowCount || 0, columnCount: g.columnCount || 0 };
}

/** Which columns the sheet formats as dates: { index: 'DATE' | 'TIME' | 'DATE_TIME' }, from one row. */
async function dateColumns(conn, id, tab, row, lastCol, opts) {
  var range = quoted(tab) + '!A' + row + ':' + lastCol + row;
  var got = await apiCall.json(conn, { path: '/spreadsheets/' + id, query: {
    ranges: range, fields: 'sheets.data.rowData.values.effectiveFormat.numberFormat.type'
  } }, opts);
  var cells = (((((got && got.sheets) || [])[0] || {}).data || [])[0] || {}).rowData;
  var values = (cells && cells[0] && cells[0].values) || [];
  var out = {};
  values.forEach(function(v, i) {
    var t = v && v.effectiveFormat && v.effectiveFormat.numberFormat && v.effectiveFormat.numberFormat.type;
    if (t === 'DATE' || t === 'TIME' || t === 'DATE_TIME') out[i] = t;
  });
  return out;
}

async function valuesOf(conn, id, range, opts) {
  var got = await apiCall.json(conn, { path: '/spreadsheets/' + id + '/values/' + encodeURIComponent(range), query: {
    majorDimension: 'ROWS', valueRenderOption: 'UNFORMATTED_VALUE', dateTimeRenderOption: 'SERIAL_NUMBER'
  } }, opts);
  return (got && got.values) || [];
}

/** Every row of the tab under its header row, page by page. */
async function* readTab(conn, input, opts, log) {
  var id = spreadsheetIdOf(input.spreadsheet);
  var tab = await tabOf(conn, id, input.sheet, opts);
  var headerRow = Math.max(1, Number(input.headerRow) || 1);
  var width = Math.max(1, tab.columnCount);
  var lastCol = columnLetter(width);
  log('Sheet: "' + (tab.sheetTitle || id) + '", tab "' + tab.title + '" (' + tab.rowCount + ' rows by ' + tab.columnCount + ' columns on the grid)',
    { phase: 'start', event: 'source', service: 'google-sheets', tab: tab.title, gridRows: tab.rowCount, gridColumns: tab.columnCount });

  var header = (await valuesOf(conn, id, quoted(tab.title) + '!A' + headerRow + ':' + lastCol + headerRow, opts))[0] || [];
  // The columns end where the header does: cells right of it have no name.
  var used = header.length;
  while (used > 0 && (header[used - 1] === '' || header[used - 1] === null || header[used - 1] === undefined)) used--;
  if (!used) throw sheetError('Row ' + headerRow + ' of tab "' + tab.title + '" is empty: it should hold the column names.', 'HEADER_EMPTY');
  var columns = headerNames(header, used);
  lastCol = columnLetter(used);
  var dates = await dateColumns(conn, id, tab.title, headerRow + 1, lastCol, opts);
  log('Columns: ' + columns.join(', '), { phase: 'start', event: 'columns', count: columns.length,
    dateColumns: Object.keys(dates).map(function(i) { return columns[i]; }) });

  var after = Math.max(0, Math.floor(Number(input.afterRow) || 0));
  var lastRow = after;
  var check = input.lastRowCheck || null;
  for (var start = headerRow + 1 + after, page = 1; start <= tab.rowCount; start += PAGE, page++) {
    common.throwIfStopped(opts.signal);
    var end = Math.min(tab.rowCount, start + PAGE - 1);
    var rows = await valuesOf(conn, id, quoted(tab.title) + '!A' + start + ':' + lastCol + end, opts);
    var kept = 0;
    for (var r = 0; r < rows.length; r++) {
      var cells = rows[r] || [];
      var row = {};
      var any = false;
      for (var c = 0; c < columns.length; c++) {
        var v = cells[c];
        if (v === '' || v === undefined) v = null;
        if (v !== null) { any = true; if (dates[c]) v = fromSerial(v, dates[c]); }
        row[columns[c]] = v;
      }
      if (!any) continue;
      lastRow = start + r - headerRow;
      check = fingerprintOf(cells, columns.length);
      kept++;
      yield row;
    }
    log('Rows ' + start + '–' + end + ': ' + kept + ' with values', { phase: 'read', event: 'page', page: page, rows: kept });
    // Google leaves out the empty rows at the end: a short page is the last one with data.
    if (rows.length < end - start + 1) break;
  }
  var onState = opts.onState;
  if (onState) onState({ lastRow: lastRow, check: check });
}

/** A row's fingerprint: its values as read. */
function fingerprintOf(cells, width) {
  var vals = [];
  for (var i = 0; i < width; i++) vals.push(cells[i] === undefined || cells[i] === '' ? null : cells[i]);
  return crypto.createHash('sha1').update(JSON.stringify(vals)).digest('hex');
}

/** No connection, or one with no sign-in (a test's stand-in address): read by the link. */
function readsByLink(input) {
  return !input.connection || !input.connection.auth;
}

/** The tab's rows as an async iterable: input = the source settings + connection. */
/** The spreadsheet's tabs, by name, in their order — what a form offers as the Tab. */
async function tabs(input, system) {
  var opts = { timeoutMs: input.timeoutMs || 60000, signal: system && system.signal };
  if (readsByLink(input)) return byLink.tabs(input, opts);
  var conn = common.connectionOf(input, 'google-sheets');
  var meta = await apiCall.json(conn, { path: '/spreadsheets/' + spreadsheetIdOf(input.spreadsheet), query: { fields: 'sheets.properties.title' } }, opts);
  return ((meta && meta.sheets) || []).map(function(s) { return (s.properties || {}).title; }).filter(Boolean);
}

function read(input, system) {
  var onState = system && typeof system.onSourceState === 'function' ? system.onSourceState : null;
  var opts = { timeoutMs: input.timeoutMs || 60000, signal: system && system.signal, onState: onState };
  if (readsByLink(input)) return byLink.readLink(input, opts, common.loggerOf(system), onState, headerNames);
  var conn = common.connectionOf(input, 'google-sheets');
  return readTab(conn, input, opts, common.loggerOf(system));
}

/** Data row n's fingerprint (1 = the first under the header), or null when there is none. */
async function rowCheck(input, n, system) {
  var opts = { timeoutMs: input.timeoutMs || 60000, signal: system && system.signal };
  if (readsByLink(input)) return byLink.rowCheck(input, n, opts);
  var conn = common.connectionOf(input, 'google-sheets');
  var id = spreadsheetIdOf(input.spreadsheet);
  var tab = await tabOf(conn, id, input.sheet, opts);
  var headerRow = Math.max(1, Number(input.headerRow) || 1);
  var header = (await valuesOf(conn, id, quoted(tab.title) + '!A' + headerRow + ':' + columnLetter(Math.max(1, tab.columnCount)) + headerRow, opts))[0] || [];
  var used = header.length;
  while (used > 0 && (header[used - 1] === '' || header[used - 1] === null || header[used - 1] === undefined)) used--;
  var at = headerRow + Math.max(1, n);
  var got = (await valuesOf(conn, id, quoted(tab.title) + '!A' + at + ':' + columnLetter(Math.max(1, used)) + at, opts))[0];
  return got && got.length ? fingerprintOf(got, used) : null;
}

module.exports = {
  name: 'google-sheets',
  description: 'Read one tab of a Google Sheet (the header row names the columns) and load its rows into a table.',
  requires: [],
  // The connection is optional: none = a sheet shared as "Anyone with the link".
  inputSchema: common.connectionInputs('Google').map(function(f) {
    return f.name === 'connectionInfoId' ? Object.assign({}, f, { required: false,
      description: 'A saved Google connection (a service-account key the sheet is shared with). Empty: the sheet is read by its link, and must be shared as "Anyone with the link".' }) : f;
  }).concat([
    { name: 'spreadsheet', type: 'string', required: true, order: 3,
      description: 'The sheet\'s link (https://docs.google.com/spreadsheets/d/…) or its id.' },
    { name: 'sheet', type: 'string', order: 4, label: 'Tab',
      description: 'The tab to read, by its name. Empty: the first tab.' },
    { name: 'headerRow', type: 'number', default: 1, order: 5, group: 'Advanced',
      description: 'The row holding the column names. Rows above it are left out. (A sheet read by its link: always row 1.)' },
    { name: 'afterRow', type: 'number', order: 6, group: 'Advanced',
      description: 'Read only the data rows after this one (1 = the first row under the header): what an earlier run already brought.' }
  ]).concat(common.LIMIT_INPUTS, common.TARGET_INPUTS),

  execute: async function(ctx) {
    var input = ctx.input || {};
    var log = common.loggerOf(ctx.system);
    log('Target: table "' + input.targetTable + '"', { phase: 'start', event: 'target', table: input.targetTable });
    return common.load(ctx, read(input, ctx.system), 'google-sheets', 'This sheet');
  },

  // The rows alone, for the move action and samples (lib/move/readers.js).
  read: read,
  tabs: tabs,
  rowCheck: rowCheck,

  // For tests.
  _spreadsheetIdOf: spreadsheetIdOf,
  _headerNames: headerNames,
  _fromSerial: fromSerial,
  _columnLetter: columnLetter
};
