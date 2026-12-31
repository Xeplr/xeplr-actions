// move action — ONE movement into a table, from any kind of source.
//
// sourceKind names where the rows come from (lib/move/readers.js):
//
//   database        handed to db-move unchanged — the SELECT is built there
//                   (aliases, the window as a WHERE, declared types)
//   files           a file in the tenant's folder (CSV, Excel, JSON, Parquet)
//   google-sheets   one tab of a sheet
//   shopify         a ShopifyQL report
//   meta-ads        an Insights report
//
// Everything after the read is the same for every kind: the column mapping
// (rename, or leave out by not listing), the row limit, and the write half
// db-move uses (lib/move/write.js) — Append, Upsert, Replace, staged writes,
// replaceFrom, the movement record for rollback, failed-batch lines, counts.
//
// The source's own settings go in `source` (what readers.js `inputs` lists for
// the kind). Its saved connection is `sourceConnectionInfoId`, swapped for the
// login by the host (lib/connections.js) into `sourceConnection` — a database
// login for 'database', an API connection for the services.
//
// ONE WINDOW, nothing about schedules — as db-move. A job decides which
// window a run takes; the services read the days in { from, to } (to not
// included), a database filters by window.column.

var dbDrivers = require('../drivers/db');
var readers = require('../move/readers');
var moveWrite = require('../move/write');
var toTable = require('../uploader/toTable');
var moveFiles = require('../move/files');
var staging = require('../drivers/db/staging');
var placeholders = require('../drivers/db/procedure').placeholders;
var dbMove = require('./db/move');
var { normalizeMapping } = require('./db/columns');
var moveChange = require('../move/change');
var { generateId } = require('@xeplr/utils/lib/helpers');

function describeColumns(mapping) {
  if (!mapping.length) return 'all source columns, unrenamed';
  return mapping.map(function(c) { return c.from === c.to ? c.from : c.from + ' → ' + c.to; }).join(', ');
}

function describeWindow(win) {
  if (!win || (!win.from && !win.to)) return 'none — reading everything the source gives';
  return (win.column ? win.column + ': ' : '') + (win.from || 'anything') + ' → ' + (win.to || 'now');
}

/** db-move's input from a database movement's. */
function dbMoveInput(input) {
  var src = input.source || {};
  return {
    sourceDbType: input.sourceDbType,
    sourceConnection: input.sourceConnection,
    mode: src.mode,
    table: src.table,
    sql: src.sql,
    params: src.params,
    columns: input.columns,
    otherColumns: input.otherColumns,
    targetDbType: input.targetDbType,
    targetConnection: input.targetConnection,
    targetTable: input.targetTable,
    writeMode: input.writeMode,
    primaryKeys: input.primaryKeys,
    staged: input.staged,
    replaceFrom: input.replaceFrom,
    window: input.window,
    where: src.where,
    movementId: input.movementId,
    batchSize: input.batchSize,
    concurrency: input.concurrency
  };
}

module.exports = {
  name: 'move',
  description: 'Move one window of rows into a table from any kind of source — a database, files, ' +
               'Google Sheets, Shopify or Meta Ads — with a column mapping and Append, Upsert or Replace.',
  requires: [],

  inputSchema: [
    { name: 'sourceKind', type: 'string', required: true, default: 'database', order: 1,
      description: readers.kinds().map(function(k) { return k.kind; }).join(' | ') },
    { name: 'sourceConnectionInfoId', type: 'string', order: 2,
      description: 'The saved connection the source reads through (a database, or an API connection). Not for files.' },
    { name: 'sourceConnection', type: 'object', order: 2.1, system: true,
      description: 'Filled from sourceConnectionInfoId by the host.' },
    { name: 'sourceDbType', type: 'string', order: 2.2, system: true,
      description: 'Filled with the saved database connection (database sources).' },
    { name: 'source', type: 'object', default: {}, order: 3,
      description: 'The source\'s own settings — what the kind asks for (lib/move/readers.js inputs).' },

    { name: 'columns', type: 'array', order: 4,
      description: 'Mapping [{ from, to }]. Listed columns only; omitted = every source column, unrenamed.' },
    { name: 'otherColumns', type: 'string', order: 4, group: 'Advanced', options: ['drop', 'keep'], default: 'drop',
      description: 'Columns the mapping does not name: drop (default) or keep, under their own names — for columns made from values, like a pivot\'s months across.' },

    { name: 'targetDbType', type: 'string', required: true, default: 'postgres', order: 5 },
    { name: 'targetConnection', type: 'object', required: true, order: 6 },
    { name: 'targetTable', type: 'string', required: true, order: 7 },

    { name: 'writeMode', type: 'string', default: 'append', order: 8, group: 'Write options',
      description: 'replace (emptied first) | upsert (needs primaryKeys) | append' },
    { name: 'primaryKeys', type: 'array', order: 9, group: 'Write options',
      description: 'Target column names for upsert.' },
    { name: 'staged', type: 'boolean', default: false, order: 10, group: 'Write options',
      description: 'Collect the rows in a staging table and move them in, in one transaction, at the end.' },
    { name: 'replaceFrom', type: 'object', order: 11, group: 'Write options',
      description: 'With staged and append: { column } — the target rows from the earliest staged value on are replaced.' },

    { name: 'window', type: 'object', order: 12, group: 'Advanced',
      description: 'One window: { from, to } (to not included); a database also takes { column }.' },
    { name: 'maxRows', type: 'number', order: 13, group: 'Advanced',
      description: 'The most rows one run may load. Past it, the run stops and says so. Empty = no limit. Not for databases.' },
    { name: 'timeoutMs', type: 'number', default: 60000, order: 14, group: 'Advanced',
      description: 'How long to wait for one page of a service.' },
    { name: 'movementId', type: 'string', order: 15, group: 'Advanced' },
    { name: 'batchSize', type: 'number', default: 5000, order: 16, group: 'Performance' },
    { name: 'concurrency', type: 'number', default: 4, order: 17, group: 'Performance' }
  ],

  execute: async function(ctx) {
    var input = ctx.input || {};
    var system = ctx.system || {};
    var reader = readers.readerFor(input.sourceKind || 'database');

    if (reader.kind === 'database') {
      return dbMove.execute({ input: dbMoveInput(input), system: system, metaStore: ctx.metaStore });
    }

    var writeMode = input.writeMode || 'append';
    var primaryKeys = (input.primaryKeys && input.primaryKeys.length) ? input.primaryKeys : null;
    moveWrite.checkWriteMode('move', writeMode, primaryKeys);
    var isFiles = reader.kind === 'files';
    // Files are loaded once each and a changed file replaces its own rows
    // (move/files.js) — that IS how their rows are kept current, so an upsert
    // has nothing left to do and would fight it.
    if (isFiles && writeMode === 'upsert') {
      var noUpsert = new Error('move: files are not upserted — each file is loaded once, and a file that changes replaces its own rows. Use Append (new and changed files) or Replace (every file again).');
      noUpsert.code = 'FILES_NO_UPSERT';
      throw noUpsert;
    }
    // A Google Sheet can be read by its link alone (shared as "Anyone with the link").
    var needsConnection = reader.connection && !reader.connectionOptional && !(reader.kind === 'files' && ((input.source || {}).sourceType || 'local') === 'local');
    if (needsConnection && !input.sourceConnection) {
      var missing = new Error('move: pick the saved ' + reader.label + ' connection to read from (sourceConnectionInfoId).');
      missing.code = input.sourceConnectionInfoId ? 'CONNECTION_NOT_FOUND' : 'CONNECTION_REQUIRED';
      throw missing;
    }

    var targetDriver = dbDrivers.getDriver(input.targetDbType);
    dbDrivers.checkDriverRequires('move', input.targetDbType, targetDriver);
    var mapping = normalizeMapping(input.columns);
    var change = moveChange.changeOf(system);
    var movementId = input.movementId || system.occurrenceId || ('mv_' + generateId());
    var log = typeof system.log === 'function' ? system.log : function() {};

    log('Movement id: ' + movementId, { phase: 'start', event: 'movement_id', movementId: movementId });
    log('Source: ' + reader.label, { phase: 'start', event: 'source', kind: reader.kind });
    log('Target: ' + input.targetDbType + ' — table "' + input.targetTable + '"',
      { phase: 'start', event: 'target', dbType: input.targetDbType, table: input.targetTable });
    log('Columns: ' + describeColumns(mapping), { phase: 'start', event: 'columns', count: mapping.length });
    log('Write mode: ' + moveWrite.describeWriteMode(writeMode, primaryKeys),
      { phase: 'start', event: 'write_mode', writeMode: writeMode, primaryKeys: primaryKeys || [] });
    if (input.staged) log('Staged: rows collect in "' + input.targetTable + '__xeplr_staging" and move into "' +
      input.targetTable + '" in one step at the end — a stop or failure before then leaves "' + input.targetTable + '" untouched',
      { phase: 'start', event: 'staged', stagingTable: input.targetTable + '__xeplr_staging' });
    log('Window: ' + describeWindow(input.window), { phase: 'start', event: 'window', window: input.window || null });

    var targetPool = await targetDriver.connect(input.targetConnection);
    try {
      // WHICH FILES THIS RUN TAKES: every matching one for Replace; else the
      // ones not loaded into this table yet, or changed since they were.
      var picked = null;
      if (isFiles) {
        var source = Object.assign({}, input.source, { connection: input.sourceConnection || null });
        var listed = await moveFiles.listSourceFiles(source);
        var loaded = writeMode === 'replace' ? [] :
          await staging.loadedFiles(targetDriver, targetPool, input.targetTable, placeholders(input.targetDbType));
        picked = moveFiles.pickNew(listed, loaded);
        log('Files: ' + listed.length + ' match' + (listed.length === 1 ? 'es' : '') + ', ' + picked.length + ' to load' +
          (writeMode === 'replace' ? ' (Replace: every file again)' : ' (new or changed since loaded)'),
          { phase: 'start', event: 'files', matched: listed.length, toLoad: picked.length });
        if (!picked.length) {
          log('Nothing new — every matching file is already loaded, unchanged', { phase: 'summary', event: 'nothing_new' });
          return { movementId: movementId, sourceKind: reader.kind, writeMode: writeMode, window: input.window || null,
            totalRows: 0, completed: 0, dropped: 0, totalBatches: 0, truncated: false, files: [] };
        }
      }
      var sourceState = null;
      var result = await moveWrite.writeMoved(ctx, {
        targetDriver: targetDriver,
        targetPool:   targetPool,
        targetTable:  input.targetTable,
        targetDbType: input.targetDbType,
        writeMode:    writeMode,
        primaryKeys:  primaryKeys,
        movementId:   movementId,
        replaceFrom:  input.replaceFrom,
        batchSize:    input.batchSize,
        concurrency:  input.concurrency,
        tenant:       true,
        // Files: the rows of each picked file replace that file's old rows,
        // and the files are recorded, in the one transaction that moves them in.
        replaceFiles: picked ? { column: moveFiles.fileColumnOf(input.source), sourceType: (input.source || {}).sourceType || 'local',
          files: picked.map(function(f) { return { path: f.path, size: f.size, modified: f.modified }; }), all: writeMode === 'replace' } : null,
        staged:       picked ? true : input.staged,
        addColumns:   moveChange.keepsOthers(input),
        open: async function() {
          log('Starting the read…', { phase: 'read', event: 'read_started' });
          // The host's change (system.changeRows, move/change.js) runs on
          // the rows as read, before the mapping: each file's rows on their
          // own, so each file still replaces only its own rows.
          if (change) log('Changing the rows before they are written', { phase: 'read', event: 'change_rows' });
          if (picked) {
            var mapRows = (mapping.length || change) ? function(rows) { return moveChange.changedAndMapped(rows, change, mapping, moveChange.keepsOthers(input)); } : null;
            var fileRows = moveFiles.rowsOfFiles(picked, source, reader.readFile, mapRows, log);
            return { rows: toTable.capRows(fileRows, input.maxRows, 'This Files source') };
          }
          var readInput = Object.assign({}, input.source, {
            connection: input.sourceConnection || null,
            window: input.window || null,
            timeoutMs: input.timeoutMs || 60000
          });
          // Where the read ended (a sheet: its last row and that row's fingerprint), for the host's next run.
          var rows = await reader.read(readInput, Object.assign({}, system, { onSourceState: function(state) { sourceState = state; } }));
          // maxRows caps what is READ, so a change that holds every row
          // (a group, a sort) never holds more than that.
          rows = toTable.capRows(rows, input.maxRows, 'This ' + reader.label + ' source');
          return { rows: await moveChange.changedAndMapped(rows, change, mapping, moveChange.keepsOthers(input)) };
        }
      });
      return Object.assign({}, result, {
        movementId: movementId,
        sourceKind: reader.kind,
        files: picked ? picked.map(function(f) { return f.path; }) : undefined,
        sourceState: sourceState || undefined,
        writeMode: writeMode,
        window: input.window || null
      });
    } finally {
      await targetDriver.close(targetPool);
    }
  },

  // For tests.
  _dbMoveInput: dbMoveInput
};
