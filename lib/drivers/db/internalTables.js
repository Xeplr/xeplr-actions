// THE TABLES THE UPLOADER MAKES FOR ITSELF, beside the tables it loads:
//
//   <table>_import_errors    rows the database refused (errorRows.js)
//   <table>__xeplr_staging   a staged load's rows until they move in (staging.js, duckdb.js)
//   __xeplr_loads            a DuckDB file's ledger of staged loads (duckdb.js)
//   __xeplr_files            the files a file movement has loaded, per table (staging.js, duckdb.js)
//   <table>__xeplr_versions  rows a load overwrote or replaced, kept by the
//                            versions plug-in (uploader/versions.js) to put back
//   __xeplr_versions_runs    that plug-in's record of the loads it kept
//
// They are the uploader's bookkeeping, not data anybody models: an app that
// lists a database's tables for people to pick from (a dataset builder, a
// cube's source picker) leaves them out with isInternalTable(). They still
// exist and are read where they belong (an import's dropped rows).

var ERRORS_SUFFIX = '_import_errors';
var STAGING_SUFFIX = require('./staging').SUFFIX;
var LOADS_LEDGER = '__xeplr_loads';
var FILES_LEDGER = '__xeplr_files';
// Reserved for the versions plug-in (uploader/versions.js), which makes them.
var VERSIONS_SUFFIX = '__xeplr_versions';
var VERSIONS_LEDGER = '__xeplr_versions_runs';

// THE COLUMNS IT ADDS TO EVERY TABLE IT LOADS: a row's own id and the
// movement that wrote it. They describe a load into THAT table, so they are
// never carried into another one — loading a loaded table elsewhere (an
// import copied into a cube's warehouse, a move between databases) leaves
// them behind and the new load stamps its own (uploader/index.js).
var INTERNAL_COLUMNS = ['__xeplr_id__', '__xeplr_movement_id__'];

function endsWith(s, suffix) {
  return s.length > suffix.length && s.slice(-suffix.length) === suffix;
}

/** Whether a table is one the uploader made for itself. Case as the database reports it. */
function isInternalTable(name) {
  var s = String(name == null ? '' : (typeof name === 'object' ? name.name || name.table || '' : name));
  return endsWith(s, ERRORS_SUFFIX) || endsWith(s, STAGING_SUFFIX) || s === LOADS_LEDGER || s === FILES_LEDGER ||
    endsWith(s, VERSIONS_SUFFIX) || s === VERSIONS_LEDGER;
}

/** Whether a column is one the uploader adds itself. A name, or { name }. */
function isInternalColumn(column) {
  var s = String(column == null ? '' : (typeof column === 'object' ? column.name || '' : column));
  return INTERNAL_COLUMNS.indexOf(s) !== -1;
}

module.exports = {
  isInternalTable: isInternalTable,
  isInternalColumn: isInternalColumn,
  INTERNAL_COLUMNS: INTERNAL_COLUMNS,
  ERRORS_SUFFIX: ERRORS_SUFFIX,
  STAGING_SUFFIX: STAGING_SUFFIX,
  LOADS_LEDGER: LOADS_LEDGER,
  FILES_LEDGER: FILES_LEDGER,
  VERSIONS_SUFFIX: VERSIONS_SUFFIX,
  VERSIONS_LEDGER: VERSIONS_LEDGER
};
