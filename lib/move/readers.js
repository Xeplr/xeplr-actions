// SOURCE KINDS — one shape for every place a movement reads from.
//
// A reader is { kind, label, connection, inputs, read(input, system) }:
//
//   connection  what saved connection it takes: 'database' | 'api' | null
//   inputs      the inputSchema of its own source settings (no connection, no
//               target, no limits) — what a form asks for this kind
//   read        input = those settings + { connection, window, timeoutMs } →
//               the rows as an async iterable (sync or async return)
//
// The readers are the workflow steps' own: file-upload, google-sheets,
// shopify-analytics, meta-ads and google-analytics export `read`, and their steps call it too, so
// a step and a movement can never read the same source two ways.
//
// 'database' has no `read` here: its movement is db-move, which builds the
// SELECT itself (column aliases, the window as a WHERE, declared types). The
// move action hands a database source to it unchanged.
//
//   kinds()            [{ kind, label, connection, connectionOptional }]
//   rowCheck(kind, input, n, system)  data row n as a fingerprint (a sheet), to see rows have not moved
//   readerFor(kind)    the reader, or throws naming the kinds there are
//   sample(kind, input, system, n)  the first n rows and their columns, then stops
//   parts(kind, input, system)      the parts a source holds, each readable on
//                                   its own: an Excel file's sheets, a Google
//                                   Sheet's tabs — or null for a kind without
//                                   parts. What a screen offers to pick from,
//                                   or to make one table of each.
//   syncKinds(kind)                 the kinds of data a service's sync offers
//                                   to tick, each one table: [{ key, label,
//                                   group, table, settings, dateColumn,
//                                   description? }] — settings are this kind's
//                                   own source settings. [] for a kind with
//                                   no fixed list (a database, files, a sheet).

var fileUpload = require('../builtins/file/upload');
var googleSheets = require('../builtins/connectors/google-sheets');
var shopify = require('../builtins/connectors/shopify-analytics');
var metaAds = require('../builtins/connectors/meta-ads');
var shopifyKinds = require('../builtins/connectors/shopify-kinds');
var metaKinds = require('../builtins/connectors/meta-kinds');
var googleAnalytics = require('../builtins/connectors/google-analytics');
var gaKinds = require('../builtins/connectors/google-analytics-kinds');
var moveFiles = require('./files');
var fileSources = require('../drivers/file');
var formats = require('../formats');

// A folder of files: which files, and the column each row's file goes in.
var FOLDER_INPUTS = [
  { name: 'folder', type: 'string', description: 'The folder to read. Instead of one file (sourcePath).' },
  { name: 'pattern', type: 'string', description: 'Which files in the folder: a name, or * and ? (sales_*.csv). Empty: every file.' },
  { name: 'fileColumn', type: 'string', default: moveFiles.FILE_COLUMN,
    description: 'The column each row\'s file goes in — how a changed file\'s rows are found and replaced.' }
];

function readFile(input) { return fileUpload.read(input, 'move'); }

// What every connector schema carries that is not the source's own setting.
var NOT_SOURCE = ['connectionInfoId', 'connection', 'maxRows', 'window', 'timeoutMs',
  'dbType', 'dbConnection', 'targetTable', 'primaryKeys', 'mode', 'movementId', 'batchSize', 'concurrency'];

function sourceInputs(schema) {
  return schema.filter(function(f) { return NOT_SOURCE.indexOf(f.name) === -1; });
}

var READERS = {
  database: {
    kind: 'database', label: 'Database', connection: 'database',
    inputs: [
      { name: 'mode', type: 'string', default: 'table', description: '"table" | "query" | "procedure"' },
      { name: 'table', type: 'string' },
      { name: 'sql', type: 'string', multiline: true },
      { name: 'params', type: 'array' }
    ],
    read: null
  },
  files: {
    // A connection for a file server (SFTP); none for the tenant's own folder.
    kind: 'files', label: 'Files', connection: 'files',
    inputs: sourceInputs(fileUpload.inputSchema).concat(FOLDER_INPUTS),
    // One file, or a folder's files one after another (each row carrying its
    // file) — what a sample reads. A movement picks which files itself
    // (builtins/move.js: only the new or changed ones).
    read: async function(input) {
      if (!input.folder) return readFile(input);
      var files = await moveFiles.listSourceFiles(input);
      return moveFiles.rowsOfFiles(files, input, readFile, null, null);
    },
    readFile: readFile,
    // An Excel file's sheets — the first matching file's, for a folder (its
    // files are expected to share a layout). Other formats have no parts.
    parts: async function(input) {
      if (input.format !== 'excel') return null;
      var sourcePath = input.sourcePath;
      if (input.folder) {
        var files = await moveFiles.listSourceFiles(input);
        if (!files.length) return [];
        sourcePath = files[0].openPath;
      }
      var source = fileSources.getSource(input.sourceType || 'local');
      var local = await source.openPath(Object.assign({}, input.sourceConfig, input.connection, { path: sourcePath }));
      try {
        return await formats.getFormat('excel').listSheets(local);
      } finally {
        if (typeof source.release === 'function') await source.release(local);
      }
    }
  },
  'google-sheets': {
    kind: 'google-sheets', label: 'Google Sheets', connection: 'api',
    // None: a sheet shared as "Anyone with the link", read by its link.
    connectionOptional: true,
    inputs: sourceInputs(googleSheets.inputSchema),
    read: googleSheets.read,
    parts: googleSheets.tabs,
    rowCheck: googleSheets.rowCheck
  },
  shopify: {
    kind: 'shopify', label: 'Shopify', connection: 'api',
    inputs: sourceInputs(shopify.inputSchema),
    read: shopify.read,
    syncKinds: shopifyKinds.syncKinds
  },
  'meta-ads': {
    kind: 'meta-ads', label: 'Meta Ads', connection: 'api',
    inputs: sourceInputs(metaAds.inputSchema),
    read: metaAds.read,
    syncKinds: metaKinds.syncKinds
  },
  'google-analytics': {
    kind: 'google-analytics', label: 'Google Analytics', connection: 'api',
    inputs: sourceInputs(googleAnalytics.inputSchema),
    read: googleAnalytics.read,
    syncKinds: gaKinds.syncKinds
  }
};

function kinds() {
  return Object.keys(READERS).map(function(k) {
    var r = READERS[k];
    return { kind: r.kind, label: r.label, connection: r.connection, connectionOptional: Boolean(r.connectionOptional) };
  });
}

function readerFor(kind) {
  var r = READERS[kind];
  if (!r) {
    var err = new Error('"' + kind + '" is not a source kind. Kinds: ' + Object.keys(READERS).join(', ') + '.');
    err.code = 'SOURCE_KIND_UNKNOWN';
    throw err;
  }
  return r;
}

/**
 * The first `n` rows of a source and their columns (in first-seen order),
 * then the read is stopped: its own stop signal is set and the iterator is
 * closed, so a service reader asks for no further page and a file is closed.
 * A caller's stop (system.signal) stops it too.
 *
 * Not for 'database' — a database sample is a LIMITed query (the host's own).
 */
async function sample(kind, input, system, n) {
  var reader = readerFor(kind);
  if (!reader.read) {
    var err = new Error('A ' + reader.label.toLowerCase() + ' source is sampled with a query, not by reading it.');
    err.code = 'SAMPLE_BY_QUERY';
    throw err;
  }
  var limit = Math.max(1, Number(n) || 50);
  var own = new AbortController();
  var outer = system && system.signal;
  function onOuter() { own.abort(); }
  if (outer) { if (outer.aborted) own.abort(); else outer.addEventListener('abort', onOuter, { once: true }); }

  var rows = [];
  var columns = [];
  var seen = {};
  var iterable = await reader.read(input, Object.assign({}, system, { signal: own.signal }));
  var it = iterable[Symbol.asyncIterator] ? iterable[Symbol.asyncIterator]() : iterable[Symbol.iterator]();
  try {
    while (rows.length < limit) {
      var step = await it.next();
      if (step.done) break;
      var row = step.value || {};
      Object.keys(row).forEach(function(c) { if (!seen[c]) { seen[c] = true; columns.push(c); } });
      rows.push(row);
    }
  } finally {
    own.abort();
    if (outer) outer.removeEventListener('abort', onOuter);
    if (typeof it.return === 'function') { try { await it.return(); } catch (_) { /* already closed */ } }
  }
  return { columns: columns, rows: rows };
}

/** The parts a source holds (an Excel file's sheets, a Google Sheet's tabs), or null for a kind without any. */
async function parts(kind, input, system) {
  var r = readerFor(kind);
  return typeof r.parts === 'function' ? r.parts(input || {}, system || {}) : null;
}

/**
 * A source's data row n as a fingerprint (a Google Sheet: 1 = the first row
 * under the header), or null when it has no such row. Compared with the
 * `check` a run reported (move's output.sourceState) to see whether the rows
 * a run brought are still where they were. Throws for a kind without rows by number.
 */
async function rowCheck(kind, input, n, system) {
  var r = readerFor(kind);
  if (typeof r.rowCheck !== 'function') {
    var err = new Error('A ' + r.label + ' source has no numbered rows to check.');
    err.code = 'NO_ROW_CHECK';
    throw err;
  }
  return r.rowCheck(input || {}, n, system || {});
}

/** The kinds of data a service's sync offers to tick ([] for a kind without a fixed list). */
function syncKinds(kind) {
  var r = readerFor(kind);
  return typeof r.syncKinds === 'function' ? r.syncKinds() : [];
}

module.exports = { kinds: kinds, readerFor: readerFor, sample: sample, parts: parts, rowCheck: rowCheck, syncKinds: syncKinds, READERS: READERS };
