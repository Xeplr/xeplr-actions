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
var dbMove = require('./db/move');
var { normalizeMapping } = require('./db/columns');
var { generateId } = require('@xeplr/utils/lib/helpers');

/** Rename on the way past; a column not in the mapping is left out. No mapping = every column as it is. */
async function* mapped(rows, mapping) {
  for await (var row of rows) {
    var out = {};
    for (var i = 0; i < mapping.length; i++) out[mapping[i].to] = row[mapping[i].from];
    yield out;
  }
}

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
    if (reader.connection && !input.sourceConnection) {
      var missing = new Error('move: pick the saved ' + reader.label + ' connection to read from (sourceConnectionInfoId).');
      missing.code = input.sourceConnectionInfoId ? 'CONNECTION_NOT_FOUND' : 'CONNECTION_REQUIRED';
      throw missing;
    }

    var targetDriver = dbDrivers.getDriver(input.targetDbType);
    dbDrivers.checkDriverRequires('move', input.targetDbType, targetDriver);
    var mapping = normalizeMapping(input.columns);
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
      var result = await moveWrite.writeMoved(ctx, {
        targetDriver: targetDriver,
        targetPool:   targetPool,
        targetTable:  input.targetTable,
        targetDbType: input.targetDbType,
        writeMode:    writeMode,
        primaryKeys:  primaryKeys,
        movementId:   movementId,
        staged:       input.staged,
        replaceFrom:  input.replaceFrom,
        batchSize:    input.batchSize,
        concurrency:  input.concurrency,
        tenant:       true,
        open: async function() {
          log('Starting the read…', { phase: 'read', event: 'read_started' });
          var readInput = Object.assign({}, input.source, {
            connection: input.sourceConnection || null,
            window: input.window || null,
            timeoutMs: input.timeoutMs || 60000
          });
          var rows = await reader.read(readInput, system);
          if (mapping.length) rows = mapped(rows, mapping);
          return { rows: toTable.capRows(rows, input.maxRows, 'This ' + reader.label + ' source') };
        }
      });
      return Object.assign({}, result, {
        movementId: movementId,
        sourceKind: reader.kind,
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
