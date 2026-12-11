// file-upload action — read from a file source (local / sftp / sharepoint /
// google), parse via a format (csv / excel / txt / json), push to a target DB.
//
// The full pipe: [source stream] → [format parser] → [rows async iterable]
//                → [uploader.upload → SqlQueue → DB]
//
// Composed from primitives that are all separately usable — a consumer that
// just wants "give me rows from this CSV without touching a DB" can call
// getFormat('csv').parseStream(fs.createReadStream(path)) directly.

var fileSources = require('../../drivers/file');
var formats     = require('../../formats');
var { expandPastedRows } = require('../../formats/pastedRows');
var dbDrivers   = require('../../drivers/db');
var toTable     = require('../../uploader/toTable');

/**
 * One file's rows as an async iterable.
 * input: { sourceType, sourcePath, sourceConfig?, format, formatConfig? }
 *
 * Some formats need a stream (csv, json — pure pipe semantics); some need a
 * file path (xlsx — the zip central directory is at the file tail, so it must
 * seek). The format declares which via `inputMode`; sources implement
 * whichever their transport can serve. Missing packages are named before
 * anything is opened.
 */
async function read(input, actionName) {
  var who = actionName || 'file-upload';
  var sourceType = input.sourceType || 'local';
  var source = fileSources.getSource(sourceType);
  fileSources.checkSourceRequires(who, sourceType, source);

  var format = formats.getFormat(input.format);
  formats.checkFormatRequires(who, input.format, format);

  // The login comes from a saved connection (connectionInfoId → connection),
  // never typed into the step: a step's input is stored with every run.
  var sourceCfg = Object.assign({}, input.sourceConfig, input.connection, { path: input.sourcePath });
  if (format.inputMode === 'path') {
    if (typeof source.openPath !== 'function') {
      throw new Error(who + ": format '" + input.format + "' requires a file path but source '" +
                      sourceType + "' does not implement openPath(). Add openPath() to the source " +
                      "(local sources should return config.path; remote sources should download to a tmp path).");
    }
    var local = await source.openPath(sourceCfg);
    var rows = format.parsePath(local, input.formatConfig || {});
    // A remote source's local copy is deleted once its rows are read, stopped or failed.
    return typeof source.release === 'function' ? released(rows, function() { return source.release(local); }) : rows;
  }
  var stream = await source.openStream(sourceCfg);
  // Closed whenever its rows stop being read — all of them, a sample's first
  // few, a stop, a failure — so no file (or SFTP session) is left open.
  return closing(format.parseStream(stream, input.formatConfig || {}), stream);
}

async function* closing(rows, stream) {
  try {
    for await (var row of rows) yield row;
  } finally {
    if (stream && !stream.destroyed && typeof stream.destroy === 'function') stream.destroy();
  }
}

async function* released(rows, release) {
  try {
    for await (var row of rows) yield row;
  } finally {
    await release();
  }
}

module.exports = {
  name: 'file-upload',
  description: 'Read a file (CSV / Excel / JSON / TXT) from a source ' +
               '(local / sftp / sharepoint / google) and push rows into a target DB table. ' +
               'Types + columns are inferred from the first N rows.',
  requires: [],   // per-source/format/driver checks happen at runtime

  inputSchema: [
    // SOURCE
    { name: 'sourceType',    type: 'string',  required: true, default: 'local', order: 1,
      description: 'local | sftp | sharepoint | google' },
    { name: 'sourcePath',    type: 'string',  required: true, order: 2,
      description: 'File path (local) or key/id (remote sources)' },
    { name: 'sourceConfig',  type: 'object',  default: {}, order: 3, group: 'Source & format',
      description: 'Source-specific settings that are not a login (the login is the saved connection).' },
    { name: 'connectionInfoId', type: 'string', order: 3.1, group: 'Source & format',
      description: 'A saved connection to the file server (SFTP: host, user, password or key, host key). Not for local files.' },
    { name: 'connection', type: 'object', order: 3.2, system: true,
      description: 'Filled from connectionInfoId by the host.' },

    // FORMAT
    { name: 'format',        type: 'string',  required: true, default: 'csv', order: 4,
      description: 'csv | excel | txt | json' },
    { name: 'formatConfig',  type: 'object',  default: {}, order: 5, group: 'Source & format',
      description: 'Format-specific options (delimiter, sheet name, etc.)' },

    // TARGET (shared with the service readers: lib/uploader/toTable.js)
  ].concat(toTable.TARGET_INPUTS),

  execute: async function(ctx) {
    var input = ctx.input || {};

    // The target's database package is checked before the file is opened,
    // so a missing one is said before anything is read.
    var driver = dbDrivers.getDriver(input.dbType);
    dbDrivers.checkDriverRequires('file-upload', input.dbType, driver);

    var rowsIterable = await read(input);
    // Rows that a paste folded into one cell, put back — only when asked
    // (formatConfig.repairPastedRows), after the person saw what was found.
    // See lib/formats/pastedRows.js.
    var repaired = [];
    if (input.formatConfig && input.formatConfig.repairPastedRows) {
      rowsIterable = expandPastedRows(rowsIterable, function(r) { repaired.push(r); });
    }

    // The target half, shared with the service readers (lib/uploader/toTable.js).
    var result = await toTable.writeRows(ctx, rowsIterable, { actionName: 'file-upload' });
    // What the repair put back, for the import's report.
    if (repaired.length) {
      result = Object.assign({}, result, { repairedPastedRows: {
        cells: repaired.length,
        rows: repaired.reduce(function(n, r) { return n + r.rows; }, 0),
        at: repaired
      } });
    }
    return result;
  },

  // The rows alone, for the move action and samples (lib/move/readers.js).
  read: read
};
