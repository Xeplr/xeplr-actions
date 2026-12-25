// THE VERSIONS PLUG-IN POINT — open here, the plug-in itself is not.
//
// A staged load changes its target in ONE transaction at the end
// (drivers/db/staging.js, duckdb.js mergeStaged). A plug-in registered here is
// called inside that transaction, BEFORE the target changes, so it can keep a
// copy of the rows about to be overwritten or deleted (an upsert's matches, a
// Replace's old rows) — and later put them back. Without one, nothing is kept
// and a rollback of an upsert or a Replace is refused, as it always was.
//
//   setVersioning(plugin | null)
//
//   plugin = {
//     wants(ctx)            → boolean. Should this load be staged and kept?
//                             ctx: { targetTable, dbType, mode, primaryKeys }.
//                             Called once per load, in the caller's tenant
//                             context (a licence check belongs here). true
//                             makes the load staged.
//     prepare(ctx)          → before the transaction (DDL: MySQL commits it
//                             inside one). ctx: { dialect, query(sql, params)
//                             → rows, targetTable, columns, movementId }
//     beforeMerge(ctx)      → inside the transaction, before the target
//                             changes. ctx adds: run(sql, params) → rows
//                             affected, rows(sql, params) → rows,
//                             stagingTable, primaryKeys, replaceAll,
//                             replaceFrom, replaceFiles
//     afterMerge(ctx)       → after the commit (prune what is no longer kept).
//                             A failure is logged, never thrown: the rows
//                             have landed.
//     rollback(ctx)         → put a movement back. ctx: { dialect, pool,
//                             targetTable, movementId, meta }. Returns a
//                             result, or null when it kept nothing for that
//                             movement (the ordinary rollback then decides).
//   }
//
// `dialect` is the driver's: { name, quoteIdent, placeholder(n),
// query(pool, sql, params) → { rows }, transaction(pool, fn(run, rows)) }.
// Only loads `wants` said yes to (or that were staged anyway) reach
// prepare/beforeMerge/afterMerge.
var _plugin = null;

function setVersioning(plugin) {
  if (plugin != null) {
    ['wants', 'prepare', 'beforeMerge', 'afterMerge', 'rollback'].forEach(function(k) {
      if (typeof plugin[k] !== 'function') throw new Error('setVersioning: the plug-in needs a ' + k + '() function');
    });
  }
  _plugin = plugin || null;
}

function versioning() { return _plugin; }

/** Whether the plug-in keeps this load. False when there is none, or it says no or fails. */
async function wanted(ctx) {
  if (!_plugin) return false;
  try { return Boolean(await _plugin.wants(ctx)); }
  catch (err) {
    console.error('[actions] the versions plug-in could not decide about "' + ctx.targetTable + '": ' + err.message + ' — nothing is kept for it.');
    return false;
  }
}

/**
 * Which run a write belongs to, from the caller's `system`: a workflow step's
 * run (`runId`), else a job's run (`occurrenceId`). Recorded on the movement
 * (import_meta.meta), so a whole run can be found and rolled back.
 */
function runOf(system) {
  system = system || {};
  if (system.runId) return { kind: 'workflow', id: String(system.runId) };
  if (system.occurrenceId) return { kind: 'job', id: String(system.occurrenceId) };
  return null;
}

module.exports = { setVersioning: setVersioning, versioning: versioning, wanted: wanted, runOf: runOf };
