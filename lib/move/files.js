// FILES AS A SOURCE — a folder, which files, and which of them are new.
//
// source settings (the move action's `source` for kind 'files'):
//   sourceType    local (the tenant's own folder) or sftp (its login = the
//                 move's saved connection, handed in as `connection`)
//   folder        the folder to read; or
//   sourcePath    one file (the file-upload way)
//   pattern       which files in the folder: a name, or * and ? (sales_*.csv).
//                 Empty: every file. Matched without case.
//   format, formatConfig   as file-upload
//   fileColumn    the column every row's file goes in (default source_file)
//
// EACH FILE IS LOADED ONCE. A run takes the files not loaded into the target
// before, known by path, size and modified time (the target's __xeplr_files,
// written in the same transaction as the rows — drivers/db/staging.js). A file
// that changed is loaded again and replaces only its own rows, found by the
// file column.

var path = require('path');
var fileSources = require('../drivers/file');

var FILE_COLUMN = 'source_file';

function fileColumnOf(source) {
  var c = String((source && source.fileColumn) || '').trim();
  return c || FILE_COLUMN;
}

/** A pattern with * and ? as a test on a file name, without case. Empty: every name. */
function matcher(pattern) {
  var p = String(pattern || '').trim();
  if (!p) return function() { return true; };
  var re = new RegExp('^' + p.split('').map(function(ch) {
    if (ch === '*') return '.*';
    if (ch === '?') return '.';
    return ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }).join('') + '$', 'i');
  return function(name) { return re.test(name); };
}

function refusal(message, code) {
  var err = new Error(message);
  err.code = code;
  return err;
}

/**
 * The files the source names, by name: [{ path, name, openPath, size, modified }].
 * `path` is how the file is known (the folder as given + its name), which is
 * what the file column and the record of loaded files hold; `openPath` is
 * what the source driver opens.
 */
async function listSourceFiles(source) {
  var sourceType = source.sourceType || 'local';
  var driver = fileSources.getSource(sourceType);
  fileSources.checkSourceRequires('move', sourceType, driver);
  if (typeof driver.listFiles !== 'function') throw refusal('Files from "' + sourceType + '" cannot be listed yet.', 'FILES_SOURCE_NOT_READY');

  var folder = source.folder;
  var only = null;
  if (!folder && source.sourcePath) {
    folder = path.posix.dirname(String(source.sourcePath).replace(/\\/g, '/'));
    only = path.posix.basename(String(source.sourcePath).replace(/\\/g, '/'));
  }
  if (!folder) throw refusal('Give the folder to read (or one file).', 'FOLDER_REQUIRED');
  var shown = String(folder).replace(/\\/g, '/').replace(/\/+$/, '');
  var wanted = only ? function(name) { return name === only; } : matcher(source.pattern);

  var listed = await driver.listFiles(Object.assign({}, source.sourceConfig, source.connection, { path: folder }));
  var out = listed.filter(function(f) { return wanted(f.name); }).map(function(f) {
    return {
      path: (shown ? shown + '/' : '') + f.name,
      name: f.name,
      openPath: f.path || f.name,
      size: f.size == null ? null : Number(f.size),
      modified: f.mtime ? new Date(f.mtime).toISOString() : null
    };
  });
  out.sort(function(a, b) { return a.name < b.name ? -1 : a.name > b.name ? 1 : 0; });
  if (only && !out.length) throw refusal('There is no file "' + source.sourcePath + '".', 'FILE_NOT_FOUND');
  return out;
}

/** The files not loaded yet, or loaded but changed since (size or modified time). */
function pickNew(files, loaded) {
  var byPath = {};
  (loaded || []).forEach(function(l) { byPath[l.path] = l; });
  return files.filter(function(f) {
    var was = byPath[f.path];
    if (!was) return true;
    return Number(was.size) !== Number(f.size) || String(was.modified || '') !== String(f.modified || '');
  });
}

/**
 * The rows of these files, one file after another, each row carrying its
 * file's path in the file column. `readFile(source)` reads one file (the
 * file-upload reader); `mapRows(rows)` is the column mapping, applied before
 * the file column is added so a mapping can never leave it out.
 */
async function* rowsOfFiles(files, source, readFile, mapRows, log) {
  var column = fileColumnOf(source);
  for (var i = 0; i < files.length; i++) {
    var f = files[i];
    if (log) log('File ' + (i + 1) + ' of ' + files.length + ': ' + f.path,
      { phase: 'read', event: 'file', index: i + 1, of: files.length, size: f.size });
    var rows = await readFile(Object.assign({}, source, { sourcePath: f.openPath }));
    if (mapRows) rows = await mapRows(rows);
    var first = true;
    for await (var row of rows) {
      if (first && Object.prototype.hasOwnProperty.call(row, column)) {
        throw refusal('"' + f.path + '" has its own column "' + column + '", where each row\'s file goes. Name another file column.', 'FILE_COLUMN_TAKEN');
      }
      first = false;
      var out = Object.assign({}, row);
      out[column] = f.path;
      yield out;
    }
  }
}

module.exports = {
  FILE_COLUMN: FILE_COLUMN,
  fileColumnOf: fileColumnOf,
  matcher: matcher,
  listSourceFiles: listSourceFiles,
  pickNew: pickNew,
  rowsOfFiles: rowsOfFiles
};
