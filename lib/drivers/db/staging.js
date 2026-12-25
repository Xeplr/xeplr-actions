// A STAGED LOAD on the server databases (Postgres, MySQL, SQL Server).
//
// A load must never leave its target half-changed because it failed. So the
// rows are written to `<target>__xeplr_staging` while it runs, and only when
// every one is in does ONE transaction change the target and move them
// across. Stopped, failed or killed before that: the target is exactly as it
// was, and the staging table is all there is to drop (the next load drops a
// leftover one anyway).
//
// What the one transaction does to the target before the staged rows go in:
//
//   replaceAll     every row goes (an import's Replace mode)
//   replaceFrom    { column }: rows from the EARLIEST STAGED value of column on
//                  go — "re-read the last N days and replace them"
//   replaceFiles   { column, sourceType, files: [{ path, size, modified }] }:
//                  rows whose column holds one of these files' paths go — a
//                  changed file replaces its own rows — and the files are
//                  recorded in `__xeplr_files` IN THE SAME TRANSACTION, so the
//                  rows and the record of what was loaded never disagree.
//                  files.all: the table was emptied for this load — the record
//                  is started again with these files
//   (none)         nothing goes: a staged append
//
// The staging table is shaped like the target, with its NOT NULL and (where
// the dialect copies them) CHECK constraints — so a row the target would
// refuse is refused while it is staged, one row at a time, and recorded in
// `<target>_import_errors` like any other, rather than failing the move.
//
// A STAGED UPSERT (primaryKeys): the one transaction upserts the staged rows
// into the target in one statement, through the target's unique index
// (dialect.upsertFromStagingSql: ON CONFLICT / ON DUPLICATE KEY / MERGE). A
// key staged twice counts once (which of the two wins is not defined, as
// between parallel batches of an unstaged upsert); rows with an empty key are
// all inserted.
//
// THE VERSIONS PLUG-IN (uploader/versions.js), for a load it keeps: prepare()
// before the transaction, beforeMerge() inside it before the target changes,
// afterMerge() after the commit.
//
// Each driver supplies only what differs: how to make the staging table, the
// files ledger, a placeholder, and how to run statements in one transaction.

var versions = require('../../uploader/versions');
var SUFFIX = '__xeplr_staging';
var MOVEMENT_COL = '__xeplr_movement_id__';
var FILES_LEDGER = '__xeplr_files';
// The most values one IN (…) carries; more files are deleted in turns, all in
// the same transaction.
var IN_CHUNK = 500;

function stagingTableFor(tableName) { return tableName + SUFFIX; }
function rowsOf(r) { return (r && r.rows) || (Array.isArray(r) ? r : []); }

/**
 * The staged rows to upsert, one per key: `keys` all set → one row each;
 * any key empty → every such row (an empty key matches nothing). `order` is
 * the dialect's ORDER BY inside ROW_NUMBER().
 */
function onePerKey(staging, colNames, keys, q, order) {
  var cols = colNames.map(q).join(', ');
  var k = keys.map(q);
  return 'SELECT ' + cols + ' FROM (SELECT ' + cols + ', ROW_NUMBER() OVER (PARTITION BY ' + k.join(', ') +
    ' ORDER BY ' + order + ') AS __xeplr_rn FROM ' + staging + ') AS __xeplr_one WHERE __xeplr_rn = 1 OR ' +
    k.map(function(x) { return x + ' IS NULL'; }).join(' OR ');
}

/**
 * @param {object} dialect - { name, quoteIdent, query(pool, sql, params), placeholder(n) (0-based),
 *                             createStagingSql(target, staging) → string[], dropTableSql(t),
 *                             filesLedgerSql(ledger) → string (CREATE IF NOT EXISTS),
 *                             nowSql, transaction(pool, fn(run)) where run(sql, params) → rows affected }
 */
function stagingFor(dialect) {
  var q = dialect.quoteIdent;
  var ph = dialect.placeholder;

  async function prepareStaging(pool, tableName) {
    var staging = stagingTableFor(tableName);
    await dropStaging(pool, tableName);
    var sqls = dialect.createStagingSql(q(tableName), q(staging));
    for (var i = 0; i < sqls.length; i++) await dialect.query(pool, sqls[i]);
    if (dialect.afterCreateStaging) await dialect.afterCreateStaging(pool, tableName, staging);
    return staging;
  }

  async function dropStaging(pool, tableName) {
    await dialect.query(pool, dialect.dropTableSql(q(stagingTableFor(tableName))));
  }

  function inList(values, from) {
    return values.map(function(_, i) { return ph(from + i); }).join(', ');
  }

  /**
   * Move the staged rows into the target in one transaction (see the top),
   * then drop the staging table.
   *
   * @returns {{ inserted, replaced }} replaced: the target rows deleted first
   */
  async function mergeStaged(pool, opts) {
    var keys = opts.primaryKeys && opts.primaryKeys.length ? opts.primaryKeys : null;
    var target = q(opts.targetTable);
    var staging = q(stagingTableFor(opts.targetTable));
    var colNames = [MOVEMENT_COL].concat(opts.columns.map(function(c) { return c.name; }));
    var cols = colNames.map(q).join(', ');
    var files = opts.replaceFiles || null;
    var ledger = q(FILES_LEDGER);
    var plugin = opts.versioned ? versions.versioning() : null;
    var kept = plugin ? {
      dialect: api, query: function(sql, params) { return dialect.query(pool, sql, params || []).then(rowsOf); },
      targetTable: opts.targetTable, stagingTable: stagingTableFor(opts.targetTable), columns: opts.columns,
      primaryKeys: keys, movementId: opts.movementId, replaceAll: Boolean(opts.replaceAll),
      replaceFrom: opts.replaceFrom || null, replaceFiles: files
    } : null;
    // DDL outside the transaction: MySQL would commit it there.
    if (files) await dialect.query(pool, dialect.filesLedgerSql(ledger));
    if (plugin) await plugin.prepare(kept);

    var counts = await dialect.transaction(pool, async function(run, rows) {
      if (plugin) await plugin.beforeMerge(Object.assign({}, kept, { run: run, rows: rows }));
      var replaced = 0;
      if (opts.replaceAll) replaced = await run('DELETE FROM ' + target);
      if (opts.replaceFrom) {
        // From what was staged, never a date passed in: the staged values came
        // through the same reads and conversions as the target's own, so the
        // boundary is exact. Nothing staged: MIN is NULL, nothing is deleted.
        var col = q(opts.replaceFrom.column);
        replaced = await run('DELETE FROM ' + target + ' WHERE ' + col + ' >= (SELECT MIN(' + col + ') FROM ' + staging + ')');
      }
      var paths = files ? files.files.map(function(f) { return f.path; }) : [];
      if (files && !opts.replaceAll) {
        for (var i = 0; i < paths.length; i += IN_CHUNK) {
          var some = paths.slice(i, i + IN_CHUNK);
          replaced += await run('DELETE FROM ' + target + ' WHERE ' + q(files.column) + ' IN (' + inList(some, 0) + ')', some);
        }
      }
      var inserted = keys
        ? await run(dialect.upsertFromStagingSql(target, staging, colNames, keys))
        : await run('INSERT INTO ' + target + ' (' + cols + ') SELECT ' + cols + ' FROM ' + staging);
      if (files) {
        if (opts.replaceAll || files.all) {
          await run('DELETE FROM ' + ledger + ' WHERE target_table = ' + ph(0), [opts.targetTable]);
        } else {
          for (var j = 0; j < paths.length; j += IN_CHUNK) {
            var batch = paths.slice(j, j + IN_CHUNK);
            await run('DELETE FROM ' + ledger + ' WHERE target_table = ' + ph(0) + ' AND file_path IN (' + inList(batch, 1) + ')',
              [opts.targetTable].concat(batch));
          }
        }
        for (var k = 0; k < files.files.length; k++) {
          var f = files.files[k];
          await run('INSERT INTO ' + ledger + ' (target_table, source_type, file_path, file_size, file_modified, movement_id, loaded_at) VALUES (' +
            [0, 1, 2, 3, 4, 5].map(ph).join(', ') + ', ' + dialect.nowSql + ')',
            [opts.targetTable, files.sourceType || null, f.path, f.size == null ? null : Number(f.size), f.modified || null, opts.movementId]);
        }
      }
      return { inserted: inserted, replaced: replaced };
    });
    // After the commit, and allowed to fail: the rows have landed.
    await dropStaging(pool, opts.targetTable).catch(function() {});
    if (plugin) {
      try { await plugin.afterMerge(kept); }
      catch (err) { console.error('[actions] after loading "' + opts.targetTable + '", the versions plug-in failed: ' + err.message); }
    }
    return counts;
  }

  // What the versions plug-in is handed: this database's own ways of quoting,
  // numbering parameters, reading and running one transaction.
  var api = {
    name: dialect.name, quoteIdent: q, placeholder: ph,
    query: function(pool, sql, params) { return dialect.query(pool, sql, params || []); },
    transaction: dialect.transaction
  };

  return { prepareStaging: prepareStaging, dropStaging: dropStaging, mergeStaged: mergeStaged, dialect: api };
}

/**
 * The files already loaded into a table: [{ sourceType, path, size, modified, movementId, loadedAt }].
 * No ledger yet = nothing loaded. Every driver (DuckDB too) answers through
 * its own query and getTableSchema.
 */
async function loadedFiles(driver, pool, targetTable, placeholder) {
  var schema = await driver.getTableSchema(pool, FILES_LEDGER);
  if (!schema || !schema.length) return [];
  var r = await driver.query(pool, 'SELECT source_type, file_path, file_size, file_modified, movement_id, loaded_at FROM ' +
    driver.quoteIdent(FILES_LEDGER) + ' WHERE target_table = ' + placeholder(0), [targetTable]);
  return (r.rows || []).map(function(x) {
    return { sourceType: x.source_type, path: x.file_path, size: x.file_size == null ? null : Number(x.file_size),
      modified: x.file_modified, movementId: x.movement_id, loadedAt: x.loaded_at };
  });
}

module.exports = {
  stagingFor: stagingFor,
  onePerKey: onePerKey,
  MOVEMENT_COL: MOVEMENT_COL,
  stagingTableFor: stagingTableFor,
  loadedFiles: loadedFiles,
  SUFFIX: SUFFIX,
  FILES_LEDGER: FILES_LEDGER
};
