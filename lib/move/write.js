// THE WRITE HALF OF A MOVEMENT — shared by db-move and move.
//
// Whatever the rows come from (a database, files, a sheet, a service), a
// movement ends the same way: Replace empties the target first, the rows go
// through upload() on a SqlQueue, a failed batch is logged with its reason and
// one row's identity (never its values), and one summary line carries every
// count. db-move used to own all of this; it lives here so every source kind
// writes, logs and counts identically.
//
//   writeMoved(ctx, opts)  → upload()'s result + { truncated }
//
// opts:
//   targetDriver, targetPool, targetTable, targetDbType
//   writeMode       'append' | 'upsert' | 'replace'
//   primaryKeys     upsert's key (target names)
//   movementId
//   staged, replaceFrom, replaceFiles, batchSize, concurrency
//   tenant          true = mtId1-4 + details from system onto the record
//   open()         async → { rows, columns? } — called AFTER Replace has
//                   emptied the target, so the source is read only once the
//                   target is ready (and its logs come in that order).
//
// A Replace the versions plug-in keeps (uploader/versions.js) is NOT emptied
// first: it goes to upload() as its staged Replace, so the one transaction at
// the end can copy the old rows before it deletes them.

var { upload } = require('../uploader');
var { SqlQueue } = require('@xeplr/utils/lib/queue');
var versions = require('../uploader/versions');

var WRITE_MODES = ['replace', 'upsert', 'append'];

/**
 * Refuse a write mode that cannot work, before anything is read or written.
 * An upsert without a key is refused rather than downgraded to an append: an
 * upsert that silently inserts is a duplicate every run, discovered a week later.
 */
function checkWriteMode(actionName, writeMode, primaryKeys) {
  if (WRITE_MODES.indexOf(writeMode) === -1) {
    throw new Error(actionName + ': writeMode must be one of ' + WRITE_MODES.join(', ') + ' (got "' + writeMode + '")');
  }
  if (writeMode === 'upsert' && !(primaryKeys && primaryKeys.length)) {
    throw new Error(actionName + ': writeMode "upsert" requires primaryKeys');
  }
}

/** The write mode, with the detail that matters for each one. */
function describeWriteMode(writeMode, primaryKeys) {
  if (writeMode === 'upsert') return 'upsert (key: ' + (primaryKeys || []).join(', ') + ')';
  return writeMode;
}

function truncateForLog(text, limit) {
  var max = limit || 800;
  var s = String(text || '').replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max) + '…' : s;
}

/**
 * HOW TO FIND A ROW, NOT WHAT IS IN IT.
 *
 * Logs are read by support engineers, copied into tickets and pasted into
 * chats — not a safe place for a customer's data. The primary key is the
 * reference somebody needs to look the row up in the source; the column count
 * says what shape the statement had. With no key there is nothing safe to
 * identify it by, and saying so is better than printing the row instead.
 */
function rowIdentity(row, primaryKeys) {
  if (!row || typeof row !== 'object') return '<no row>';
  var keys = Object.keys(row);
  if (primaryKeys && primaryKeys.length) {
    var parts = primaryKeys.map(function(k) {
      return k + '=' + String(row[k] === undefined ? '<missing>' : row[k]).slice(0, 60);
    });
    return parts.join(', ') + '  (' + keys.length + ' columns)';
  }
  return 'no primary key configured — cannot identify the row; columns were: ' +
    truncateForLog(keys.join(', '), 300);
}

/**
 * Empty the target, if it is there at all. TRUNCATE first, DELETE as the
 * fallback: a foreign key pointing at the table makes TRUNCATE illegal in
 * every dialect, and that is not a reason to fail the movement.
 */
async function truncateIfExists(driver, pool, table) {
  var existing = await driver.getTableSchema(pool, table);
  if (!existing || !existing.length) return false;
  try {
    await driver.query(pool, 'TRUNCATE TABLE ' + driver.quoteIdent(table), []);
  } catch (e) {
    await driver.query(pool, 'DELETE FROM ' + driver.quoteIdent(table), []);
  }
  return true;
}

// A Replace whose old rows the versions plug-in will keep: only into a table
// that is already there (a first load has nothing to keep), and not a files
// Replace, which upload() replaces by file.
async function keepsReplace(driver, o) {
  if (typeof driver.mergeStaged !== 'function' || o.replaceFiles || o.replaceFrom || !versions.versioning()) return false;
  var schema = await driver.getTableSchema(o.targetPool, o.targetTable);
  if (!schema || !schema.length) return false;
  return versions.wanted({ targetTable: o.targetTable, dbType: o.targetDbType || null, mode: 'replace', primaryKeys: null });
}

async function writeMoved(ctx, o) {
  var system = (ctx && ctx.system) || {};
  var log = typeof system.log === 'function' ? system.log : null;
  var writeMode = o.writeMode || 'append';
  var primaryKeys = (o.primaryKeys && o.primaryKeys.length) ? o.primaryKeys : null;
  var targetDriver = o.targetDriver;

  var connections = {};
  connections[o.targetTable] = o.targetPool;
  // Counted here rather than derived later: "20 rows across 3 statements" is a
  // bad batch, "20 rows in 20 statements" is bad data.
  var droppedGroups = 0;
  var queue = new SqlQueue({
    connections: connections,
    // Through driver.query, not conn.query: each driver normalizes the result
    // shape AND binds params dialect-correctly.
    executor: async function(item, conn) { await targetDriver.query(conn, item.sql, item.params || []); },
    concurrency: o.concurrency || 4,
    maxAttempts: 3,

    // WHY A ROW DID NOT ARRIVE — which batch, why, and one row's identity.
    // Facts in meta (an analyzer groups by them), the sentence in the message.
    // Nothing here is customer data: identifiers, counts, the database's error.
    onErrorTable: function(info) {
      droppedGroups++;
      var meta = (info.item && info.item.meta) || {};
      var rows = meta.rows || [];
      var reason = (info.error && info.error.message) || 'unknown error';
      if (!log) return;
      log('BATCH ' + (meta.batchRef || '?') + ' FAILED — ' + rows.length + ' row(s) dropped: ' + reason, {
        phase: 'write',
        event: 'batch_failed',
        batchRef: meta.batchRef || null,
        rows: rows.length,
        reason: reason,
        errorCode: info.errorCode || null,
        errorKind: info.errorKind || null,
        attempts: info.attempts || null,
        rowIdentity: rows.length ? rowIdentity(rows[0], primaryKeys) : null,
        movementId: o.movementId,
        targetTable: o.targetTable
      });
    }
  });

  try {
    // TRUNCATE BEFORE READING A SINGLE ROW, and only if the table is already
    // there — on a first run upload() creates it. A failed load then leaves the
    // target empty until somebody runs it again: the accepted trade (staged
    // writes exist for a target that must never be seen empty).
    var truncated = false;
    var keptReplace = writeMode === 'replace' && await keepsReplace(targetDriver, o);
    if (writeMode === 'replace' && !keptReplace) truncated = await truncateIfExists(targetDriver, o.targetPool, o.targetTable);
    if (truncated && log) log('Target table emptied first (replace)',
      { phase: 'write', event: 'target_truncated', table: o.targetTable });

    var source = await o.open();

    var result = await upload({
      source:         source.rows,
      driver:         targetDriver,
      connection:     o.targetPool,
      targetTable:    o.targetTable,
      // A replace has just emptied the table, so there is nothing to conflict
      // with — keys would build an upsert that can never fire and would demand
      // a unique index the target may not have.
      primaryKeys:    writeMode === 'upsert' ? primaryKeys : null,
      // Null = upload() infers from the values.
      columns:        source.columns || null,
      // A column the table lacks is added (otherColumns 'keep'), not refused.
      addColumns:     Boolean(o.addColumns),
      movementId:     o.movementId,
      queue:          queue,
      connectionName: o.targetTable,
      dbType:         o.targetDbType,      // recorded in import_meta
      metaStore:      ctx.metaStore,
      batchSize:      o.batchSize,
      // The tenant on the movement record — as file-upload and the service
      // readers always did. db-move never passed it; it still doesn't
      // (o.tenant false), so its records stay exactly as they were.
      mtId1: o.tenant ? system.mtId1 : undefined, mtId2: o.tenant ? system.mtId2 : undefined,
      mtId3: o.tenant ? system.mtId3 : undefined, mtId4: o.tenant ? system.mtId4 : undefined,
      details:        o.tenant ? system.details : undefined,
      // From the caller's `system`, not `input`: a progress reporter is a
      // function, and an action's input is data that is stored in job rows.
      onProgress:     system.onProgress || null,
      signal:         system.signal || null,
      staged:         Boolean(o.staged),
      mode:           keptReplace ? 'replace' : undefined,
      run:            versions.runOf(system),
      replaceFrom:    o.replaceFrom || null,
      replaceFiles:   o.replaceFiles || null
    });

    // Every count upload() has, not just the headline one — "read" and
    // "loaded" legitimately differ, and the difference is what this line is for.
    if (log) {
      var bits = [(result.completed || 0) + ' loaded'];
      if ((result.totalRows || 0) !== (result.completed || 0)) bits.push((result.totalRows || 0) + ' read');
      if (result.dropped) {
        bits.push(result.dropped + ' dropped' +
          (droppedGroups ? ' in ' + droppedGroups + ' failed batch(es) — see the BATCH … FAILED lines for which' : ''));
      }
      if (result.merged) {
        bits.push('moved into the table in one step (' + result.merged.inserted + ' in' +
          (result.merged.replaced ? ', ' + result.merged.replaced + ' replaced' : '') + ')');
      }
      bits.push((result.totalBatches || 0) + ' batch' + (result.totalBatches === 1 ? '' : 'es'));
      bits.push(((result.durationMs || 0) / 1000).toFixed(1) + 's');
      log('Done — ' + bits.join(', ') + ' — into "' + o.targetTable + '"' +
        (result.aborted ? ' (ABORTED)' : ''), {
        phase: 'summary',
        event: result.aborted ? 'movement_aborted' : 'movement_done',
        movementId: o.movementId,
        targetTable: o.targetTable,
        read: result.totalRows || 0,
        loaded: result.completed || 0,
        dropped: result.dropped || 0,
        failedBatches: droppedGroups,
        batches: result.totalBatches || 0,
        durationMs: result.durationMs || 0,
        aborted: Boolean(result.aborted),
        writeMode: writeMode
      });
    }

    return Object.assign({}, result, { truncated: truncated });
  } finally {
    queue.stop();
  }
}

module.exports = {
  WRITE_MODES: WRITE_MODES,
  writeMoved: writeMoved,
  checkWriteMode: checkWriteMode,
  describeWriteMode: describeWriteMode,
  rowIdentity: rowIdentity,
  truncateForLog: truncateForLog,
  truncateIfExists: truncateIfExists
};
