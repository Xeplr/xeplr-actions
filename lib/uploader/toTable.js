// ROWS INTO A TABLE — the target half every importing action shares.
//
// file-upload reads a file, the service readers (builtins/connectors/) read an
// API; both end the same way: rows → upload() → the target table, with the
// same target inputs, the same movement record, progress and stop switch.
//
//   TARGET_INPUTS           the inputSchema entries for the target (spread into an action's schema)
//   writeRows(ctx, rows, o) rows (async iterable of objects) → upload() → its result
//   capRows(rows, maxRows, what)  stops a source past maxRows, saying so

var { upload } = require('./index');
var dbDrivers   = require('../drivers/db');
var { SqlQueue } = require('@xeplr/utils/lib/queue');
var { generateId } = require('@xeplr/utils/lib/helpers');

var TARGET_INPUTS = [
  { name: 'dbType',        type: 'string',  required: true, default: 'postgres', order: 10 },
  { name: 'dbConnection',  type: 'object',  required: true, order: 11 },
  // The table picked from the target database's own (or a new one named).
  { name: 'targetTable',   type: 'string',  required: true, order: 12, label: 'Table',
    optionsFrom: 'tables', dependsOn: 'dbInfoId', allowNew: 'a new table' },
  { name: 'primaryKeys',   type: 'array',   order: 13, group: 'Advanced' },
  { name: 'mode',          type: 'string',  order: 14, group: 'Advanced', label: 'How to write',
    options: [{ value: 'append', label: 'Add the rows' }, { value: 'replace', label: 'Replace the table\'s rows' }, { value: 'new', label: 'Make a new table' }],
    description: "What the target must be: 'new' (refused if it exists), 'append' (it must exist) or 'replace' " +
      "(it must exist; its rows are replaced in one transaction once every row is in). Omitted: created if missing, else appended." },
  { name: 'movementId',    type: 'string',  order: 20, group: 'Advanced' },
  { name: 'batchSize',     type: 'number',  default: 5000, order: 21, group: 'Performance' },
  { name: 'concurrency',   type: 'number',  default: 4,    order: 22, group: 'Performance' }
];

/**
 * A source that stops past `maxRows` rows: refused, naming the limit, before
 * the next row is written. 0 / missing = no limit.
 */
async function* capRows(rows, maxRows, what) {
  var limit = Number(maxRows) || 0;
  var n = 0;
  for await (var row of rows) {
    n++;
    if (limit && n > limit) {
      var err = new Error((what || 'This import') + ' has more than ' + limit.toLocaleString('en-IN') +
        ' rows, the most one import may load. Narrow it (a shorter date range, fewer groupings), or move to a bigger plan.');
      err.code = 'TOO_MANY_ROWS';
      err.maxRows = limit;
      throw err;
    }
    yield row;
  }
}

/**
 * Write `rows` into the target named by the action's input.
 * opts: { actionName } — how a missing database package names the caller.
 */
async function writeRows(ctx, rows, opts) {
  var input = ctx.input || {};
  var system = ctx.system || {};
  var o = opts || {};

  var driver = dbDrivers.getDriver(input.dbType);
  dbDrivers.checkDriverRequires(o.actionName || 'import', input.dbType, driver);

  var movementId = input.movementId || system.occurrenceId || ('mv_' + generateId());
  var pool = await driver.connect(input.dbConnection);
  var connections = {};
  connections[input.targetTable] = pool;

  var queue = new SqlQueue({
    connections: connections,
    executor: async function(item, conn) { await conn.query(item.sql, item.params || []); },
    concurrency: input.concurrency || 4,
    maxAttempts: 3
  });

  try {
    return await upload({
      source:         rows,
      driver:         driver,
      connection:     pool,
      targetTable:    input.targetTable,
      primaryKeys:    (input.primaryKeys && input.primaryKeys.length) ? input.primaryKeys : null,
      mode:           input.mode || null,
      movementId:     movementId,
      queue:          queue,
      connectionName: input.targetTable,
      dbType:         input.dbType,   // recorded in import_meta
      batchSize:      input.batchSize,
      // Movement metadata persists to xeplr_configs when the caller supplies
      // a meta store (meta-store-knex); else no-op. mtId1-4/details are
      // opaque tenant/app context — see runner.js's ctx.system passthrough.
      metaStore:      ctx.metaStore,
      mtId1: system.mtId1, mtId2: system.mtId2, mtId3: system.mtId3, mtId4: system.mtId4,
      details:        system.details,
      // Progress and the stop switch: without them a long import could
      // neither say how far it had got nor be stopped.
      onProgress:     system.onProgress || null,
      signal:         system.signal || null,
      run:            require('./versions').runOf(system)
    });
  } finally {
    queue.stop();
    await driver.close(pool);
  }
}

module.exports = { TARGET_INPUTS: TARGET_INPUTS, writeRows: writeRows, capRows: capRows };
