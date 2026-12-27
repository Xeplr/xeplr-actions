// Uploader — spool + SqlQueue + driver orchestrator.
//
//   const { upload, rollback } = require('@xeplr/actions').uploader;
//
//   await upload({
//     source,          // async iterable of rows
//     driver,          // e.g. require('.../drivers/db/postgres')
//     connection,      // decrypted config object OR pool
//     targetTable,
//     primaryKeys,     // optional — enables UPSERT
//     columns,         // optional — [{ name, type }] in the logical vocabulary
//                       // (string|number|boolean|date|datetime|object|array).
//                       // Supplied, types are DECLARED and the first batch is
//                       // not sampled at all. Omitted, they are inferred from
//                       // the first batch's values, which is right for a CSV
//                       // and wrong wherever the source has a schema to ask.
//                       // See beforeAll.
//     movementId,      // required — the correlation key
//     queue,           // required — a SqlQueue instance
//     connectionName,  // key used in queue.connections; defaults to targetTable
//     batchSize:          5000,
//     firstBatchScanRows: 1000,
//     metaStore,       // defaults to meta-store-noop
//     mtId1..mtId4,    // optional — forwarded to metaStore verbatim, tenant scoping
//     details,         // optional — forwarded to metaStore verbatim, app-specific context
//                       // (filename, connectionId, who ran it, ...) the engine itself
//                       // has no business knowing about
//     errorTable,      // defaults to `<targetTable>_import_errors`
//     batchDir,        // where NDJSON files spool to. Defaults to the tenant's tmp/ (lib/dataDir.js)
//     keepBatchFiles,  // default false — clean up NDJSON files after success
//     replaceFrom,     // optional, staged: { column } — the move deletes target
//                       // rows from the earliest staged value on first (see mergeStaged)
//     replaceFiles,    // optional, staged: { column, sourceType, files: [{ path, size, modified }] }
//                       // — the move deletes the rows of these files (column = path)
//                       // and records them in __xeplr_files, in the same transaction
//     mode,            // optional: 'new' | 'append' | 'replace' — what the target
//                       // must be (see MODES). Omitted: create it if missing,
//                       // else append, as before modes existed.
//     staged,          // default false. true: batches land in <targetTable>__xeplr_staging
//                       // and move into the target in ONE transaction at the end, so a
//                       // load that stops or dies midway never touched the target.
//                       // Every driver has mergeStaged (drivers/db/staging.js for
//                       // the server databases, duckdb.js's own). Upserts: DuckDB only.
//     onProgress,      // optional ({rowsRead, batches}) => void, called per batch.
//                       // Rows READ, not rows confirmed written — see onBatch.
//                       // Throwing in it cannot fail the movement.
//   })
//
// EXECUTION MODEL (production-critical — read this):
//
//   The source (Excel, CSV, DB cursor, etc.) is decoupled from the target
//   DB via the streaming/spool primitive. Rows flow like this:
//
//     [source rows] → spool writes NDJSON files → onBatch reads and pushes to SqlQueue → DB
//
//   Why: a slow DB (or a big SqlQueue backlog) must NEVER back-pressure all
//   the way to the source parser. Some source parsers (xlsx-stream-reader
//   specifically) emit rows from a SAX event handler and don't respect
//   downstream backpressure — an in-memory row pile grows unboundedly until
//   V8 OOMs. Spool breaks that chain by landing rows on disk between the
//   two stages.
//
// See project_xeplr_actions_streaming.md for the full contract.

var { isInternalColumn } = require('../drivers/db/internalTables');
var path = require('path');
var fsp = require('fs/promises');

var { inferColumns } = require('./infer');
var { spool, readBatchFile } = require('../streaming');
var versions = require('./versions');

// Postgres protocol caps at 65,535 parameters per query. We stay comfortably
// under it — the effective batch cap becomes `maxParamsPerBatch / paramsPerRow`.
var DEFAULT_MAX_PARAMS = 30000;

async function upload(opts) {
  opts = normalizeOptions(opts);
  // KEPT BY THE VERSIONS PLUG-IN (versions.js), when one is registered and
  // says yes: staged, so the one transaction at the end can copy what it
  // changes before it changes it.
  if (typeof opts.driver.mergeStaged === 'function' && await versions.wanted({
    targetTable: opts.targetTable, dbType: opts.dbType || null, mode: opts.mode || null, primaryKeys: opts.primaryKeys || null
  })) {
    opts.staged = true;
    opts.versioned = true;
  }
  var driver = opts.driver;
  var startedAt = Date.now();

  var rowsSeen = 0;
  var poolIsExternal = looksLikePool(opts.connection);
  var pool = poolIsExternal ? opts.connection : await driver.connect(opts.connection);

  // Shared state across the spool hooks (beforeAll → onBatch* → afterAll).
  var columns = null;
  var effectiveBatchSize = null;
  var totalBatches = 0;

  var spoolResult = null;
  var runDir = null;
  // A staged load's staging table, once made — and whether its rows have moved
  // into the target. Anything else at the end means they never will: dropped.
  var staged = false;
  var merged = null;

  // STOPPING ON REQUEST (opts.signal, an AbortSignal). The writes still queued
  // are dropped the moment it fires — in-flight ones settle — and the read
  // stops at the next batch. What was written stays, identified by
  // movementId, for the caller to roll back or keep.
  if (opts.signal && opts.signal.aborted) throw stoppedError();
  var onStop = opts.signal ? function() { opts.queue.abort(opts.movementId, 'stopped'); } : null;
  if (onStop) opts.signal.addEventListener('abort', onStop, { once: true });

  // WHERE A REFUSED ROW GOES: `<targetTable>_import_errors`, with the
  // database's reason. The queue splits a failing batch down to the rows the
  // database refuses and hands each one to its onErrorTable hook — whose
  // default does nothing, so every one of them used to vanish, leaving only a
  // count ("63 dropped") and nothing anyone could look at, fix or re-load.
  var refused = recordRefusedRows(opts, driver, pool);
  // Each row's place in the source (1-based), to say WHICH row was refused.
  // Keyed by the row object itself: a split batch slices the same objects, so
  // the number survives however far the queue bisects.
  var rowNumbers = refused.rowNumbers;

  try {
    // WHAT THE TARGET MUST BE, checked before a row is read: a New table must
    // not exist, and Append and Replace need one that does — a typo in the
    // name would otherwise make a fresh table and "append" to nothing.
    if (opts.mode) await checkMode(opts, driver, pool);

    var summary = await spool(opts.source, {
      runId:        opts.movementId,
      batchDir:     opts.batchDir,
      batchSize:    opts.batchSize,
      maxInFlight:  1,
      maxMemoryMB:  opts.spoolMaxMemoryMB || 128,

      target: {
        // Bootstrap: first batch is on disk. Work out the column types, run
        // DDL, reconcile against the target's existing schema, then compute
        // the safe batch size for INSERT.
        beforeAll: async function(ctx) {
          runDir = ctx.batchDir;
          var declared;
          if (opts.columns && opts.columns.length) {
            // DECLARED, so nothing is guessed.
            //
            // Inference reads VALUES, which is the only option for a CSV and
            // the wrong one when the source has a schema you can just ask for.
            // The failures are quiet and permanent: Postgres hands `numeric`
            // to node as a STRING, so a money column arrives as strings, is
            // inferred as text, and the target column is created TEXT — you
            // find out when somebody tries to SUM it. An all-null sample types
            // as string for the same reason. A zero-padded code becomes a
            // number and loses its leading zeros.
            //
            // The guess is fine when it is all you have. It should not be what
            // happens when it is not.
            declared = opts.columns;
          } else {
            var sample = await readBatchFile(ctx.firstBatchPath);
            var scanLimit = Math.min(sample.length, opts.firstBatchScanRows);
            declared = inferColumns(sample.slice(0, scanLimit));
          }
          // OUR OWN COLUMNS NEVER COME ALONG. A source that was itself loaded
          // by the uploader (an import's table, a replica) has its own
          // __xeplr_id__ and __xeplr_movement_id__; carried here they clashed
          // with this table's ("already exists") and would have claimed rows
          // for a load that never wrote them. This load stamps its own.
          declared = declared.filter(function(c) { return !isInternalColumn(c); });
          columns = await runBootstrap(driver, pool, opts.targetTable, declared, opts.primaryKeys, opts.staged, opts.addColumns);
          if (opts.staged) {
            opts.writeTable = await driver.prepareStaging(pool, opts.targetTable);
            staged = true;
          }
          effectiveBatchSize = Math.min(opts.batchSize, safeBatchSize(columns.length, opts.maxParamsPerBatch));
          await opts.metaStore.recordStart(opts.movementId, {
            targetTable:   opts.targetTable,
            connectionKey: opts.connectionName,   // opaque label, not a real connection
            dbType:        opts.dbType,            // recorded when the caller supplies it
            columns:       columns,
            primaryKeys:   opts.primaryKeys,
            mode:          opts.mode || null,
            run:           opts.run || null,
            // Kept by the versions plug-in: its rollback puts back what this
            // load overwrote. Screens read it to offer and word Roll back.
            versioned:     Boolean(opts.versioned),
            mtId1: opts.mtId1, mtId2: opts.mtId2, mtId3: opts.mtId3, mtId4: opts.mtId4,
            details:       opts.details
          });
        },

        // Each rotated NDJSON file becomes onBatch(rows, meta). We subdivide
        // into safe-INSERT-sized chunks and enqueue each to SqlQueue.
        // addToQueue awaits when queue is over its 200MB backpressure, which
        // in turn awaits spool's next batch — the whole pipeline throttles
        // correctly, but disk (not memory) is the buffer.
        onBatch: async function(rows, meta) {
          if (opts.signal && opts.signal.aborted) throw stoppedError();
          if (!columns) throw new Error('uploader: onBatch before beforeAll — spool contract violated');
          for (var n = 0; n < rows.length; n++) {
            if (rows[n] && typeof rows[n] === 'object') rowNumbers.set(rows[n], rowsSeen + n + 1);
          }
          for (var off = 0; off < rows.length; off += effectiveBatchSize) {
            var chunk = rows.slice(off, off + effectiveBatchSize);
            // A NAME FOR THIS BATCH, carried all the way to the failure.
            //
            // Without one, "20 rows dropped" is unactionable: there is nothing
            // to look up, nothing to re-run, nothing to tell somebody over the
            // phone. b<spool batch>.<chunk> is stable for a given run and
            // enough for a human to find the rows again in the source.
            var batchRef = 'b' + (meta ? meta.batchIndex : totalBatches) +
              '.' + Math.floor(off / effectiveBatchSize);
            await enqueueBatch(opts, chunk, columns, batchRef);
            totalBatches++;
          }
          rowsSeen += rows.length;
          // WHAT HAS BEEN READ, not what has landed — the queue is still
          // draining behind this. Deliberately so: for a long movement the only
          // honest live number is "rows so far", and waiting for the write to
          // confirm would report nothing for minutes.
          //
          // No total, because for a query source there isn't one to know
          // without running it twice. A caller that wants a percentage has to
          // supply its own denominator.
          //
          // rowsWritten is what HAS landed, from the write queue's own count,
          // so a caller can show both and see whether writing keeps up.
          if (opts.onProgress) {
            try {
              opts.onProgress({ rowsRead: rowsSeen, batches: meta ? meta.batchIndex + 1 : totalBatches, rowsWritten: writtenSoFar(opts) });
            } catch (e) { /* a reporting failure must not fail the movement */ }
          }
        }
      }
    });

    spoolResult = summary;

    // Empty source — spool created no batches, so beforeAll never fired.
    // Nothing to do downstream; return an empty-but-valid summary.
    if (!columns) {
      // beforeAll never fired, so recordStart never happened — this is the
      // only chance to give the row its plan/tenant context (meta-store-knex
      // handles this via its insert-fallback path).
      await opts.metaStore.recordEnd(opts.movementId, {
        status: 'completed', totalRows: 0, totalBatches: 0, completed: 0, dropped: 0,
        targetTable: opts.targetTable, connectionKey: opts.connectionName, dbType: opts.dbType,
        mtId1: opts.mtId1, mtId2: opts.mtId2, mtId3: opts.mtId3, mtId4: opts.mtId4,
        details: opts.details
      });
      return {
        movementId:   opts.movementId,
        tables:       { main: opts.targetTable, errors: opts.errorTable },
        columns:      [],
        totalRows:    0,
        totalBatches: 0,
        completed:    0,
        dropped:      0,
        aborted:      false,
        durationMs:   Date.now() - startedAt
      };
    }

    // Wait for the DB writes to finish (spool has finished feeding the queue).
    //
    // The read is over but the queue can take minutes more to drain, and
    // nothing reported progress while it did — so a caller watching for
    // progress saw a busy movement go silent. Reported here whenever the
    // written count MOVES (never on a bare timer: a stuck write must go quiet).
    var drainWatch = opts.onProgress ? watchWrites(opts, function() {
      return { rowsRead: rowsSeen, batches: totalBatches, rowsWritten: writtenSoFar(opts), phase: 'writing' };
    }) : null;
    try {
      await opts.queue.drain();
    } finally {
      if (drainWatch) drainWatch.stop();
    }
    var errorRows = await refused.flush();
    // Stopped while the queue drained: not a finished movement.
    if (opts.signal && opts.signal.aborted) throw stoppedError();

    var stats = opts.queue.stats(opts.movementId) || {};
    var status = stats.aborted ? 'aborted' : 'completed';

    // THE ONE STEP THAT TOUCHES THE TARGET, for a staged load. Not for an
    // aborted one: its rows are dropped with the staging table, in finally.
    if (staged && !stats.aborted) {
      if (opts.onProgress) {
        try {
          opts.onProgress({ rowsRead: rowsSeen, batches: totalBatches, rowsWritten: writtenSoFar(opts), phase: 'merging' });
        } catch (e) { /* reporting must not fail the movement */ }
      }
      merged = await driver.mergeStaged(pool, {
        targetTable: opts.targetTable,
        columns:     columns,
        primaryKeys: opts.primaryKeys,
        movementId:  opts.movementId,
        replaceFrom: opts.replaceFrom,
        replaceFiles: opts.replaceFiles,
        replaceAll:  opts.replaceAll,
        versioned:   Boolean(opts.versioned)
      });
    }
    await opts.metaStore.recordEnd(opts.movementId, {
      status:       status,
      totalRows:    summary.totalRows,
      totalBatches: totalBatches,
      completed:    stats.completed || 0,
      dropped:      stats.dropped || 0
    });

    return {
      movementId:   opts.movementId,
      tables:       { main: opts.targetTable, errors: opts.errorTable },
      columns:      columns,
      totalRows:    summary.totalRows,
      totalBatches: totalBatches,
      completed:    stats.completed || 0,
      dropped:      stats.dropped || 0,
      // Of the dropped rows, how many are in the error table to look at —
      // { recorded, notRecorded, reason? }. Rows dropped without the database
      // refusing them (a movement that gave up) are counted, never recorded.
      errorRows:    errorRows,
      aborted:      !!stats.aborted,
      // Staged only: what the move put in the target — { inserted, replaced }.
      // For a Replace, `replaced` is how many rows the table held before.
      merged:       merged,
      mode:         opts.mode || null,
      // The versions plug-in kept what this load overwrote (versions.js).
      versioned:    Boolean(opts.versioned),
      durationMs:   Date.now() - startedAt
    };
  } finally {
    refused.detach();
    // A staged load that did not move its rows: stopped, failed, aborted.
    // Its staging table is all it wrote, and dropping it is the whole undo.
    if (staged && !merged && pool) {
      try { await driver.dropStaging(pool, opts.targetTable); } catch (_) {}
    }
    // Best-effort cleanup: delete the NDJSON spool directory unless caller
    // asked to keep it (e.g. for later resume / audit).
    if (runDir && !opts.keepBatchFiles) {
      try { await fsp.rm(runDir, { recursive: true, force: true }); } catch (_) {}
    }
    if (!poolIsExternal && pool) await driver.close(pool);
    if (onStop) opts.signal.removeEventListener('abort', onStop);
  }
}

// How many refused rows to write in one INSERT into the error table.
var ERROR_ROWS_PER_INSERT = 200;

/**
 * Hook this movement into the queue's onErrorTable, writing every row the
 * database refuses to `<targetTable>_import_errors` — row number, reason,
 * the statement, and the row itself as JSON. Whatever hook the caller gave
 * the queue still runs first. Writing is best-effort: a failure to record is
 * counted and reported, never a failure of the movement.
 *
 * @returns {{ rowNumbers: WeakMap, flush: () => Promise<{recorded, notRecorded, reason?}>, detach: () => void }}
 */
function recordRefusedRows(opts, driver, pool) {
  var queue = opts.queue;
  var previous = queue.onErrorTable;
  var rowNumbers = new WeakMap();
  var pending = [];
  var writes = [];
  var tally = { recorded: 0, notRecorded: 0, reason: null };
  var canWrite = typeof driver.buildInsertErrorRowsSql === 'function';

  function write(entries) {
    if (!canWrite) {
      tally.notRecorded += entries.length;
      tally.reason = tally.reason || 'this database driver cannot write the error table';
      return;
    }
    var built = driver.buildInsertErrorRowsSql(opts.targetTable, opts.movementId, entries);
    writes.push(driver.query(pool, built.sql, built.params).then(
      function() { tally.recorded += entries.length; },
      function(err) { tally.notRecorded += entries.length; tally.reason = tally.reason || err.message; }
    ));
  }

  queue.onErrorTable = function(info) {
    try { if (previous) previous.apply(queue, arguments); } catch (_) { /* the caller's hook cannot stop recording */ }
    var item = info && info.item;
    if (!item || item.movementId !== opts.movementId) return;
    var rows = (item.meta && item.meta.rows) || [];
    var reason = (info.error && info.error.message) || info.reason || 'unknown error';
    if (info.errorCode != null) reason = reason + ' [' + info.errorCode + ']';
    rows.forEach(function(row) {
      pending.push({ rowNum: rowNumbers.get(row), error: reason, sql: rows.length === 1 ? item.sql : null, row: row });
    });
    while (pending.length >= ERROR_ROWS_PER_INSERT) write(pending.splice(0, ERROR_ROWS_PER_INSERT));
  };

  return {
    rowNumbers: rowNumbers,
    flush: async function() {
      if (pending.length) write(pending.splice(0));
      await Promise.all(writes);
      var out = { recorded: tally.recorded, notRecorded: tally.notRecorded };
      if (tally.reason) out.reason = tally.reason;
      return out;
    },
    detach: function() { queue.onErrorTable = previous; }
  };
}

/** The error a stopped movement ends with: code 'STOPPED', so a caller can tell it from a failure. */
function stoppedError() {
  var err = new Error('Stopped by request');
  err.code = 'STOPPED';
  return err;
}

// Rollback a movement — drop from main + error tables, clear meta row.
// Graceful queue abort first (in-flight SQLs allowed to settle).
//
// Refuses outright for any movement recorded with primaryKeys (i.e. it ran
// as an upsert). UPSERT's ON CONFLICT/ON DUPLICATE KEY/MERGE stamps
// __xeplr_movement_id__ onto every row it MATCHES, not just the ones it
// creates (see buildInsertSql in each driver) — so a pre-existing row that
// was merely updated ends up tagged with this run's movementId too. Deleting
// by that column can't tell "created by this run" from "already existed and
// got touched by it" apart after the fact, so there is no safe partial
// rollback to fall back to — the whole operation is refused.
async function rollback(opts) {
  if (!opts || !opts.movementId)  throw new Error('rollback: movementId is required');
  if (!opts.driver)               throw new Error('rollback: driver is required');
  if (!opts.connection)           throw new Error('rollback: connection is required');
  if (!opts.targetTable)          throw new Error('rollback: targetTable is required');

  var meta = null;
  if (opts.metaStore && opts.metaStore.getById) meta = await opts.metaStore.getById(opts.movementId);

  // KEPT BY THE VERSIONS PLUG-IN: it puts the movement back itself (rows it
  // added go, rows it overwrote or replaced come back), whatever its mode.
  // null = it kept nothing for this movement; the rules below decide.
  var plugin = versions.versioning();
  if (plugin && opts.driver.versionsDialect) {
    if (opts.queue) {
      opts.queue.abort(opts.movementId, 'rollback');
      await opts.queue.drain();
    }
    var vPoolIsExternal = looksLikePool(opts.connection);
    var vPool = vPoolIsExternal ? opts.connection : await opts.driver.connect(opts.connection);
    try {
      var restored = await plugin.rollback({
        dialect: opts.driver.versionsDialect, pool: vPool, targetTable: opts.targetTable,
        movementId: opts.movementId, meta: meta
      });
      if (restored) {
        if (opts.metaStore) {
          await opts.metaStore.recordEnd(opts.movementId, Object.assign({ status: 'rolled-back' }, restored));
        }
        return restored;
      }
    } finally {
      if (!vPoolIsExternal) await opts.driver.close(vPool);
    }
  }

  if (meta) {
    // A REPLACE emptied the table before its rows went in. Deleting its rows
    // now would leave the table empty, not as it was — the old rows are gone.
    var metaOf = meta && meta.meta && typeof meta.meta === 'string' ? JSON.parse(meta.meta) : (meta && meta.meta);
    if (metaOf && metaOf.mode === 'replace') {
      throw new Error('rollback: this import replaced the table\'s rows — they cannot be brought back by deleting the new ones, ' +
        'so it cannot be rolled back. Import the earlier data again to restore it.');
    }
    if (meta && meta.primary_keys && meta.primary_keys.length) {
      throw new Error(
        'rollback: this movement used upsert (primary keys: ' + meta.primary_keys.join(', ') + ') — ' +
        'rolling back could delete rows that already existed and were only updated, not created. ' +
        'Rollback is not supported for upsert movements.'
      );
    }
  }

  if (opts.queue) {
    opts.queue.abort(opts.movementId, 'rollback');
    await opts.queue.drain();
  }

  var rowsSeen = 0;
  var poolIsExternal = looksLikePool(opts.connection);
  var pool = poolIsExternal ? opts.connection : await opts.driver.connect(opts.connection);

  try {
    var result = await opts.driver.rollbackMovement(pool, opts.targetTable, opts.movementId);
    if (opts.metaStore) {
      await opts.metaStore.recordEnd(opts.movementId, {
        status: 'rolled-back',
        mainDeleted:  result.mainDeleted,
        errorDeleted: result.errorDeleted
      });
    }
    return result;
  } finally {
    if (!poolIsExternal) await opts.driver.close(pool);
  }
}

// ─── helpers ────────────────────────────────────────────────────────────

function normalizeOptions(opts) {
  opts = Object.assign({}, opts);
  if (!opts.source)       throw new Error('upload: source is required');
  if (!opts.driver)       throw new Error('upload: driver is required');
  if (!opts.connection)   throw new Error('upload: connection is required');
  if (!opts.targetTable)  throw new Error('upload: targetTable is required');
  if (!opts.movementId)   throw new Error('upload: movementId is required');
  if (!opts.queue)        throw new Error('upload: queue is required (a SqlQueue)');
  opts.batchSize          = opts.batchSize          || 5000;
  opts.firstBatchScanRows = opts.firstBatchScanRows || 1000;
  // Per-dialect parameter ceiling: PG/MySQL ~65k, but SQL Server caps at 2100
  // params + 1000 rows/statement. Drivers advertise `maxParams`; fall back to
  // the PG-safe default when a driver doesn't.
  opts.maxParamsPerBatch  = opts.maxParamsPerBatch  ||
    (opts.driver && opts.driver.maxParams) || DEFAULT_MAX_PARAMS;
  opts.metaStore          = opts.metaStore          || require('./meta-store-noop');
  opts.errorTable         = opts.errorTable         || (opts.targetTable + '_import_errors');
  opts.connectionName     = opts.connectionName     || opts.targetTable;
  // The tenant's own temporary folder (lib/dataDir.js) unless the host names one.
  opts.batchDir           = opts.batchDir           || require('../dataDir').scratch();
  opts.keepBatchFiles     = !!opts.keepBatchFiles;
  opts.staged             = !!opts.staged;
  // A driver that matches upsert keys only in a staged move (DuckDB: its
  // written files keep no index) stages every upsert, asked or not.
  if (opts.driver && opts.driver.stagesUpserts && (opts.primaryKeys || []).length) opts.staged = true;
  opts.writeTable         = null;
  opts.replaceFrom        = opts.replaceFrom || null;
  opts.replaceFiles       = opts.replaceFiles || null;
  if (opts.mode != null && MODES.indexOf(opts.mode) === -1) {
    throw new Error('upload: mode must be one of ' + MODES.join(', ') + ' — got "' + opts.mode + '"');
  }
  // REPLACE IS STAGED: the rows go to a staging table while the import runs,
  // and one transaction empties the target and moves them in at the end — so
  // an import that fails or is stopped never leaves the table empty.
  opts.replaceAll = opts.mode === 'replace';
  if (opts.replaceAll) {
    if ((opts.primaryKeys || []).length) throw new Error('upload: Replace empties the table first, so it takes no primaryKeys (that is an upsert)');
    if (opts.replaceFrom) throw new Error('upload: Replace replaces the whole table; replaceFrom replaces a range — choose one');
    opts.staged = true;
  }
  if (opts.replaceFrom) {
    if (!opts.replaceFrom.column) throw new Error('upload: replaceFrom needs a column');
    if ((opts.primaryKeys || []).length) throw new Error('upload: replaceFrom replaces a range, so it takes no primaryKeys');
    opts.staged = true;
  }
  if (opts.replaceFiles) {
    if (!opts.replaceFiles.column || !Array.isArray(opts.replaceFiles.files)) throw new Error('upload: replaceFiles needs a column and its files');
    if ((opts.primaryKeys || []).length) throw new Error('upload: replaceFiles replaces each file\'s rows, so it takes no primaryKeys');
    if (opts.replaceFrom) throw new Error('upload: replaceFiles replaces files; replaceFrom replaces a range — choose one');
    opts.staged = true;
  }
  if (opts.staged && typeof opts.driver.mergeStaged !== 'function') {
    throw new Error('upload: staged loads are not supported for this database — its driver has no mergeStaged');
  }
  // A STAGED UPSERT: the rows collect in the staging table and ONE statement
  // at the end upserts them into the target (DuckDB matches keys in the move;
  // the server databases upsert through their unique index). Every driver
  // with mergeStaged does it.
  return opts;
}

// What an import may do to its target. 'new': make it — refused if it exists.
// 'append': add to it — it must exist. 'replace': empty it and load — it must
// exist; staged, so a failed import leaves it as it was.
var MODES = ['new', 'append', 'replace'];

async function checkMode(opts, driver, pool) {
  var schema = await driver.getTableSchema(pool, opts.targetTable);
  var exists = !!(schema && schema.length);
  if (opts.mode === 'new' && exists) {
    throw refusal('Table "' + opts.targetTable + '" already exists. Choose Append to add to it or Replace to replace its rows, or give a new name.');
  }
  if (opts.mode !== 'new' && !exists) {
    throw refusal('Table "' + opts.targetTable + '" does not exist, so there is nothing to ' + (opts.mode === 'append' ? 'append to' : 'replace') +
      '. Check the name, or choose New table.');
  }
}

function refusal(message) {
  var err = new Error(message);
  err.code = 'TARGET_REFUSED';
  return err;
}

/**
 * The file's columns against an existing table — what an import would do,
 * said before it does it. Matched by exact name; the framework's own columns
 * are left out.
 *
 * @param {object} opts - { driver, connection (config or pool), targetTable, columns: string[] }
 * @returns {Promise<{ exists, matched: string[], extra: string[], missing: [{ name, required }] }>}
 *   extra: in the file, not the table — the import would be refused.
 *   missing: in the table, not the file — left empty; `required` when the
 *   column takes no empty value and has no default, so every row would be refused.
 */
async function compareToTable(opts) {
  var driver = opts.driver;
  var poolIsExternal = looksLikePool(opts.connection);
  var pool = poolIsExternal ? opts.connection : await driver.connect(opts.connection);
  try {
    var schema = (await driver.getTableSchema(pool, opts.targetTable)) || [];
    var table = schema.filter(function(c) { return c.name.indexOf('__xeplr_') !== 0; });
    var fileCols = (opts.columns || []).filter(function(n) { return n != null && n !== ''; }).map(String);
    var inTable = {};
    table.forEach(function(c) { inTable[c.name] = c; });
    var inFile = {};
    fileCols.forEach(function(n) { inFile[n] = true; });
    return {
      exists: schema.length > 0,
      matched: fileCols.filter(function(n) { return inTable[n]; }),
      extra: schema.length ? fileCols.filter(function(n) { return !inTable[n]; }) : [],
      missing: table.filter(function(c) { return !inFile[c.name]; }).map(function(c) {
        return { name: c.name, required: c.nullable === false && !c.hasDefault };
      })
    };
  } finally {
    if (!poolIsExternal) await driver.close(pool);
  }
}

function safeBatchSize(columnCount, maxParams) {
  var paramsPerRow = columnCount + 1;   // +1 for __xeplr_movement_id__
  return Math.max(1, Math.floor(maxParams / paramsPerRow));
}

async function runBootstrap(driver, pool, targetTable, columns, primaryKeys, staged, addColumns) {
  await driver.query(pool, driver.buildCreateTableSql(targetTable, columns, primaryKeys));
  await driver.query(pool, driver.buildCreateErrorTableSql(targetTable));

  // Idempotent DDL via the driver's ensure-methods — the guard syntax differs
  // per dialect (PG: IF NOT EXISTS; MySQL: introspect-then-DDL; MSSQL:
  // IF OBJECT_ID/COL_LENGTH), so the driver owns it, not this file.
  await driver.ensureMovementColumn(pool, targetTable);
  // A staged upsert matches keys in its move and needs no index — see the
  // DuckDB driver's "staged loads" section for why it must not have one.
  // The server databases' staged upsert still writes through it.
  if (!staged || !driver.stagesUpserts) await driver.ensureUpsertIndex(pool, targetTable, primaryKeys);

  var targetSchema = await driver.getTableSchema(pool, targetTable);
  var { reconcileColumns } = require('./reconcile');
  var reconciled = reconcileColumns(columns, targetSchema, driver.dataTypeToLogical);

  // A ZONELESS SOURCE COLUMN IN A ZONED TARGET COLUMN. Tables created before
  // zoneless date-times had their own type hold them as instants (the digits
  // read as UTC). The target's type would win and keep it so forever — so it
  // is retyped to zoneless, once, keeping those same digits. Only where the
  // dialect has the two kinds (Postgres, DuckDB); MySQL DATETIME and SQL
  // Server DATETIME2 are zoneless already.
  var retype = reconciled.filter(function(c) { return c.sourceType === 'localdatetime' && c.targetType === 'datetime'; });
  if (retype.length && typeof driver.buildRetypeToLocalDateTimeSql === 'function') {
    for (var r = 0; r < retype.length; r++) {
      await driver.query(pool, driver.buildRetypeToLocalDateTimeSql(targetTable, retype[r].name));
    }
    reconciled = reconcileColumns(columns, await driver.getTableSchema(pool, targetTable), driver.dataTypeToLogical);
  }

  var missing = reconciled.filter(function(c) { return c.missing; });
  // addColumns: a column the table does not have yet is ADDED, typed from the
  // values — a move that keeps columns made from values (a pivot's new month).
  // Otherwise refused, as always: a column appearing by surprise is a mistake
  // more often than not.
  if (missing.length > 0 && addColumns) {
    var alters = driver.buildAlterTableAddSql(targetTable, missing.map(function(c) { return { name: c.name, type: c.type }; }));
    for (var a = 0; a < alters.length; a++) await driver.query(pool, alters[a]);
    reconciled = reconcileColumns(columns, await driver.getTableSchema(pool, targetTable), driver.dataTypeToLogical);
    missing = reconciled.filter(function(c) { return c.missing; });
  }
  if (missing.length > 0) {
    throw new Error(
      'upload: source has columns not present in target table "' + targetTable + '": ' +
      missing.map(function(c) { return c.name; }).join(', ') +
      '. ALTER TABLE to add them, or omit them from the source.'
    );
  }
  return reconciled;
}

/** Rows this movement has written so far, from the write queue's own count. */
function writtenSoFar(opts) {
  try {
    var st = opts.queue && opts.queue.stats ? opts.queue.stats(opts.movementId) : null;
    return st && st.completed != null ? st.completed : null;
  } catch (e) { return null; }
}

/**
 * While the queue drains, report progress each time the written count moves.
 * Checked every `everyMs`; a count that has not moved reports nothing, so a
 * stuck write goes quiet rather than looking alive.
 */
function watchWrites(opts, build, everyMs) {
  var last = writtenSoFar(opts);
  var timer = setInterval(function() {
    var now = writtenSoFar(opts);
    if (now == null || now === last) return;
    last = now;
    try { opts.onProgress(build()); } catch (e) { /* reporting must not fail the movement */ }
  }, everyMs || 2000);
  if (timer.unref) timer.unref();
  return { stop: function() { clearInterval(timer); } };
}

async function enqueueBatch(opts, rows, columns, batchRef) {
  var driver     = opts.driver;
  // Staged: plain inserts into the staging table; the keys are matched once,
  // in the move.
  var target     = opts.writeTable || opts.targetTable;
  var movementId = opts.movementId;
  var pks        = opts.staged ? null : opts.primaryKeys;

  function rowsToSql(rs) { return driver.buildInsertSql(target, rs, columns, movementId, pks); }

  var built = rowsToSql(rows);
  await opts.queue.addToQueue({
    movementId: movementId,
    connection: opts.connectionName,
    sql:        built.sql,
    params:     built.params,
    meta: {
      rows:       rows,
      rowCount:   rows.length,
      // Travels with the statement so a drop can name which batch it was.
      batchRef:   batchRef || null,
      rowsToSql:  rowsToSql,
      errorTable: opts.errorTable
    }
  });
}

function looksLikePool(v) {
  return v && typeof v.query === 'function' && typeof v.host !== 'string';
}

/**
 * Did a staged movement reach its target? Read from the target's own ledger,
 * written in the same transaction as the move — so for a run that ended
 * without saying (its process was killed) this is the answer, not a guess.
 * Returns the ledger row, or null.
 */
async function wasCommitted(opts) {
  if (!opts || !opts.movementId) throw new Error('wasCommitted: movementId is required');
  if (!opts.driver || typeof opts.driver.committedMovement !== 'function') {
    throw new Error('wasCommitted: this database keeps no load ledger');
  }
  var poolIsExternal = looksLikePool(opts.connection);
  var pool = poolIsExternal ? opts.connection : await opts.driver.connect(opts.connection);
  try {
    return await opts.driver.committedMovement(pool, opts.movementId);
  } finally {
    if (!poolIsExternal) await opts.driver.close(pool);
  }
}

var { inferColumnType } = require('./infer');

module.exports = {
  upload:          upload,
  watchWrites:     watchWrites,
  stoppedError:    stoppedError,
  rollback:        rollback,
  wasCommitted:    wasCommitted,
  inferColumns:    inferColumns,
  inferColumnType: inferColumnType,
  compareToTable:  compareToTable,
  MODES:           MODES,
  makeMetaStore:   require('./meta-store-knex'),
  // The versions plug-in point (versions.js): keep what a load overwrites.
  setVersioning:   versions.setVersioning,
  runOf:           versions.runOf
};
