// db-move action — ONE data movement, source database to target database.
//
// Composes: drivers.db.<source> + drivers.db.<target> + move/write (upload + SqlQueue)
//
// ── why this is not db-fetch chained into db-push ────────────────────────
//
// It could be, and it would be worse. db-fetch spools its whole result to an
// NDJSON file and db-push reads it back, so a 40M-row move lands on disk in
// full before a single row reaches the target. That round trip buys nothing
// here: driver.fetchStream is an ASYNC GENERATOR of rows and upload() takes an
// async iterable of rows, so the two plug straight together and the movement is
// one streamed pass. upload()'s own spool still breaks backpressure between
// source and target — that is what it is for — it just does it in batches
// rather than staging the entire result first.
//
// The chained version stays useful for what it is good at: two runs at
// different times, or a file that outlives the movement. This is for when you
// want the rows in the target.
//
// ── one window, and nothing about schedules ──────────────────────────────
//
// The action moves ONE window and has no idea whether it is a backfill, an
// hourly top-up or somebody pressing a button. That is deliberate and it is
// the whole seam:
//
//   db-move(window: Jan 1 → Feb 1)   ┐
//   db-move(window: Feb 1 → Mar 1)   ├ a monthly backfill
//   db-move(window: Mar 1 → Apr 1)   ┘
//   db-move(window: 14:00 → 15:00)     an hourly job
//   db-move()                          everything, once
//
// Same action every time. "Incremental", "historical" and "one-off" are not
// features of a movement; they are a caller deciding which window to ask for.
// Whatever schedules it — a job, a workflow, a for-loop — lives outside.
//
// ── the column mapping is SQL, not a transform ───────────────────────────
//
// `columns: [{ from: 'date', to: 'dt_created' }]` becomes
// `SELECT "date" AS "dt_created"`, so rows arrive already carrying TARGET
// names. inferColumns and buildCreateTableSql then need no notion of mapping
// at all: the CREATE is built from the target names, the SELECT from the source
// names, and nothing in the uploader has to know the two ever differed.
//
// A stored procedure is the exception — you cannot alias `EXEC proc` — so for
// mode 'procedure' the mapping is applied as a row transform on the way past.
// Same for the window: a table or query gets a WHERE, a procedure has to be
// handed the range as its own parameters, and if it does not take them then
// this refuses rather than filtering a full result set in memory and calling it
// incremental.

var moveWrite  = require('../../move/write');
var dbDrivers  = require('../../drivers/db');
// HOW A PROCEDURE IS CALLED lives in one place, shared with the db-procedure
// action — this file used to own that knowledge, which meant a procedure could
// only be called by moving its output somewhere. See drivers/db/procedure.js.
var procedureCall = require('../../drivers/db/procedure');
var { declaredColumns, normalizeMapping } = require('./columns');
var moveChange = require('../../move/change');
var { generateId } = require('@xeplr/utils/lib/helpers');

var describeWriteMode = moveWrite.describeWriteMode;

module.exports = {
  name: 'db-move',
  description: 'Move one window of rows from a source DB (table, query or procedure) into a ' +
               'target DB table, in a single streamed pass. Column mapping becomes SELECT ' +
               'aliases; writeMode is replace | upsert | append.',
  requires: [],   // per-driver requires checked at runtime once the dbTypes are known

  inputSchema: [
    { name: 'sourceDbType',    type: 'string', required: true, default: 'postgres', order: 1,
      description: 'postgres | mysql | mssql' },
    { name: 'sourceConnection', type: 'object', required: true, order: 2,
      description: 'Source connection config: { host, port, user, password, database }' },
    { name: 'mode',            type: 'string', default: 'table', order: 3,
      description: '"table" | "query" | "procedure"' },
    { name: 'table',           type: 'string', order: 4,
      description: 'Source table (mode="table").' },
    { name: 'sql',             type: 'string', order: 5, multiline: true, control: 'sql',
      description: 'Source SQL (mode="query") or the procedure name (mode="procedure").' },
    { name: 'params',          type: 'array',  order: 6,
      description: 'Bind params for the source SQL or procedure.' },

    { name: 'columns',         type: 'array',  order: 7,
      description: 'Mapping [{ from, to }]. Omitted = every source column, unrenamed.' },
    { name: 'otherColumns',    type: 'string', order: 7, group: 'Advanced', options: ['drop', 'keep'], default: 'drop',
      description: 'Columns the mapping does not name: drop (default) or keep under their own names. Keep reads every source column and maps in JS.' },

    { name: 'targetDbType',    type: 'string', required: true, default: 'postgres', order: 8,
      description: 'postgres | mysql | mssql' },
    { name: 'targetConnection', type: 'object', required: true, order: 9,
      description: 'Target connection config.' },
    { name: 'targetTable',     type: 'string', required: true, order: 10 },

    { name: 'writeMode',       type: 'string', default: 'append', order: 11, group: 'Write options',
      description: 'replace (truncate first) | upsert (needs primaryKeys) | append' },
    { name: 'primaryKeys',     type: 'array',  order: 12, group: 'Write options',
      description: 'Target column names for UPSERT. Required when writeMode="upsert".' },

    { name: 'staged',          type: 'boolean', default: false, order: 12.5, group: 'Write options',
      description: 'Write into a staging table and move it into the target in one transaction at ' +
                   'the end, so a movement that stops or fails midway never touches the target. ' +
                   'DuckDB targets only.' },

    { name: 'replaceFrom',     type: 'object', order: 12.6, group: 'Write options',
      description: 'With staged and append: { column }. The final move first deletes the target ' +
                   'rows where column >= the earliest staged value, then inserts the staged rows, in the ' +
                   'same one transaction — "re-load the last N days" for a table with no key, or a date ' +
                   'with no time. Read the source from the cutoff; nothing staged deletes nothing.' },

    { name: 'window',          type: 'object', order: 13, group: 'Advanced',
      description: 'One window: { column, from, to }. Half-open — from <= x < to. ' +
                   'Omitted = no filter. For mode="procedure", also needs { fromParam, toParam }.' },

    { name: 'ordered',         type: 'boolean', order: 13.2, group: 'Advanced',
      description: 'Read in the order of the window\'s column and write one batch at a time, so a run ' +
                   'stopped midway leaves only the OLDEST rows written and "continue from the highest ' +
                   'value" carries on with no gap. Empty = on for a window with a column and no end ' +
                   '(continuing from a value) that is not staged; false = never; true = always (one column).' },
    { name: 'where',           type: 'string', order: 13.5, group: 'Advanced',
      description: 'A raw SQL condition ANDed into the source query — "department_id = 42", ' +
                   '"EXTRACT(HOUR FROM created) = 2". Runs on the SOURCE database, so its own ' +
                   'functions and dialect apply. Omitted = no condition. Not supported for ' +
                   'mode="procedure", which has no WHERE to add it to.' },
    { name: 'movementId',      type: 'string', order: 14, group: 'Advanced',
      description: 'Correlation key for rollback. Defaults to system.occurrenceId or a fresh id.' },
    { name: 'batchSize',       type: 'number', default: 5000, order: 15, group: 'Performance' },
    { name: 'concurrency',     type: 'number', default: 4,    order: 16, group: 'Performance' }
  ],

  execute: async function(ctx) {
    var input = ctx.input || {};
    var system = ctx.system || {};

    var writeMode = input.writeMode || 'append';
    var primaryKeys = (input.primaryKeys && input.primaryKeys.length) ? input.primaryKeys : null;
    // Refused before anything is read: see move/write.js checkWriteMode.
    moveWrite.checkWriteMode('db-move', writeMode, primaryKeys);

    var sourceDriver = dbDrivers.getDriver(input.sourceDbType);
    dbDrivers.checkDriverRequires('db-move', input.sourceDbType, sourceDriver);
    var targetDriver = dbDrivers.getDriver(input.targetDbType);
    dbDrivers.checkDriverRequires('db-move', input.targetDbType, targetDriver);
    if (typeof sourceDriver.fetchStream !== 'function') {
      throw new Error('db-move: source driver "' + input.sourceDbType + '" does not implement fetchStream');
    }

    // A host's change to the rows (system.changeRows, move/change.js) reads
    // EVERY source column — the change may need one the mapping leaves out —
    // and the mapping is applied after it, in JS, to the changed columns.
    var change = moveChange.changeOf(system);
    // otherColumns 'keep' too: the SELECT cannot name columns it does not know.
    var keepOthers = moveChange.keepsOthers(input);
    var mapInJs = Boolean(change || keepOthers);
    var readInput = mapInJs ? Object.assign({}, input, { columns: [] }) : input;
    var ordered = readsInOrder(input, writeMode);
    var plan = buildSourcePlan(sourceDriver, readInput, { ordered: ordered });
    var movementId = input.movementId || system.occurrenceId || ('mv_' + generateId());

    // ONE LINE PER STEP, in the order they actually happen — the point is a
    // log somebody can read top to bottom and know exactly what this run did
    // and how far it got, without guessing from a single packed summary
    // sentence. system.log is optional: a caller that passes nothing (a plain
    // runAction call with no logging wired up) costs this action nothing.
    if (system.log) {
      // The correlation key — what a MoveRun row stores, what rollback would
      // undo, and what ties this run to import_meta in xeplr_configs. Logged
      // first and by itself so it's the one thing findable by eye even in a
      // long log, if that's what someone is cross-referencing against.
      // THE RUN'S OWN SHAPE, as facts as well as sentences.
      //
      // This is the block that answers "what was this movement even supposed
      // to do" — the first question when the numbers look wrong — so an
      // analyzer needs it structured rather than reconstructed from prose.
      // Identifiers, schema and configuration only; no customer values.
      system.log('Movement id: ' + movementId,
        { phase: 'start', event: 'movement_id', movementId: movementId });
      system.log('Source: ' + input.sourceDbType + ' "' + connDbName(input.sourceConnection) + '" — ' + describeSource(input),
        { phase: 'start', event: 'source', dbType: input.sourceDbType,
          database: connDbName(input.sourceConnection), mode: input.mode || 'table',
          table: input.table || null });
      system.log('Target: ' + input.targetDbType + ' "' + connDbName(input.targetConnection) + '" — table "' + input.targetTable + '"',
        { phase: 'start', event: 'target', dbType: input.targetDbType,
          database: connDbName(input.targetConnection), table: input.targetTable });
      system.log('Columns: ' + describeColumns(input.columns),
        { phase: 'start', event: 'columns', count: (input.columns || []).length });
      system.log('Write mode: ' + describeWriteMode(writeMode, primaryKeys),
        { phase: 'start', event: 'write_mode', writeMode: writeMode, primaryKeys: primaryKeys || [] });
      if (input.staged) system.log('Staged: rows collect in "' + input.targetTable + '__xeplr_staging" and move into "' +
        input.targetTable + '" in one step at the end — a stop or failure before then leaves "' + input.targetTable + '" untouched',
        { phase: 'start', event: 'staged', stagingTable: input.targetTable + '__xeplr_staging' });
      if (ordered) system.log('Read in order of "' + input.window.column + '", one batch written at a time — a stop leaves only the oldest rows written, so the next run continues with no gap',
        { phase: 'start', event: 'ordered', column: input.window.column });
      system.log('Window: ' + describeWindow(input.window),
        { phase: 'start', event: 'window',
          // Bounds are CONFIGURATION — a date range somebody chose — not rows
          // out of the customer's tables. The `where` text is deliberately not
          // here for the opposite reason; see the SQL line.
          window: input.window || null });
    }

    var sourcePool = await sourceDriver.connect(input.sourceConnection);
    var targetPool = await targetDriver.connect(input.targetConnection);

    try {
      // The write half — Replace's truncate, the queue, failed-batch lines and
      // the summary — is shared with the move action: ../../move/write.js.
      var result = await moveWrite.writeMoved(ctx, {
        targetDriver:  targetDriver,
        targetPool:    targetPool,
        targetTable:   input.targetTable,
        targetDbType:  input.targetDbType,
        writeMode:     writeMode,
        primaryKeys:   primaryKeys,
        movementId:    movementId,
        staged:        input.staged,
        replaceFrom:   input.replaceFrom,
        addColumns:    keepOthers,
        batchSize:     input.batchSize,
        // IN ORDER = ONE AT A TIME: with several batches in flight a later one
        // can land before an earlier one, and a stop between them leaves a
        // hole below the copy's highest value.
        concurrency:   ordered ? 1 : input.concurrency,
        open: async function() {
          // THE SOURCE'S DECLARED TYPES, where the source has any to declare.
          // Without this upload() infers from the first batch's VALUES, which
          // is correct for a CSV and quietly lossy here — see declaredColumns.
          // After a change the columns are the change's, not the table's:
          // their types come from the values.
          var declared = mapInJs ? null : await declaredColumns(sourceDriver, sourcePool, input);

          // The actual SQL, so a discrepancy is checkable against the source
          // directly. Truncated: a query's SQL can be arbitrarily long. Its
          // parameters are NOT logged: a `where` can carry the customer's values.
          if (system.log) system.log('SQL: ' + moveWrite.truncateForLog(plan.sql),
            { phase: 'read', event: 'source_sql', sql: plan.sql, mode: input.mode || 'table' });
          if (system.log) system.log('Starting the read…', { phase: 'read', event: 'read_started' });
          var rows = sourceDriver.fetchStream(sourcePool, {
            sql: plan.sql,
            params: plan.params,
            batchSize: input.batchSize || 5000,
            // The stop reaches the source database too — an ORDER BY or a
            // GROUP BY can keep it busy long before the first row comes back.
            signal: system.signal
          });
          // Only a procedure needs this — see the note at the top. For a table
          // or query the aliases are already in the SELECT.
          if (plan.renameInJs) rows = renamed(rows, plan.renameInJs);
          if (mapInJs) {
            if (change && system.log) system.log('Changing the rows before they are written', { phase: 'read', event: 'change_rows' });
            rows = await moveChange.changedAndMapped(rows, change, normalizeMapping(input.columns), keepOthers);
          }
          return { rows: rows, columns: declared };
        }
      }).catch(function(err) {
        // A STOP IS A STOP, wherever it lands: the source's cancel (now that
        // the read takes the signal) says QUERY_STOPPED, but a caller tells a
        // stopped movement from a failed one by code STOPPED.
        if (err && err.code === 'QUERY_STOPPED' && system.signal && system.signal.aborted) {
          var stopped = require('../../uploader').stoppedError();
          if (err.output) stopped.output = err.output;
          throw stopped;
        }
        throw err;
      });

      return Object.assign({}, result, {
        movementId: movementId,
        writeMode:  writeMode,
        // Echoed back so a caller driving a backfill can log which window this
        // was without holding on to what it sent.
        window:     input.window || null,
        sourceSql:  plan.sql
      });
    } finally {
      await sourceDriver.close(sourcePool);
      await targetDriver.close(targetPool);
    }
  }
};

/** A short, human phrase for what's being read — the log line, not the SQL. */
function describeSource(input) {
  var mode = input.mode || (input.table ? 'table' : 'query');
  if (mode === 'table') return 'table "' + input.table + '"';
  if (mode === 'procedure') return 'procedure "' + input.sql + '"';
  return 'a query';
}

/** The database name off a connection config — never the password. */
function connDbName(connection) {
  return (connection && connection.database) || '?';
}

/** What range, if any, this run actually asked for. */
function describeWindow(win) {
  if (!win) return 'none — moving everything';
  if (win.fromParam || win.toParam) {
    return '@' + (win.fromParam || '?') + ' / @' + (win.toParam || '?') + ': ' +
      (win.from || 'anything') + ' → ' + (win.to || 'now');
  }
  if (win.column) return win.column + ': ' + (win.from || 'anything') + ' → ' + (win.to || 'now');
  return 'none — moving everything';
}

/** What the column mapping actually does, for the log line. */
function describeColumns(columns) {
  var mapping = normalizeMapping(columns);
  if (!mapping.length) return 'all source columns, unrenamed';
  return mapping.map(function(c) { return c.from === c.to ? c.from : c.from + ' → ' + c.to; }).join(', ');
}

// What the columns actually are: see ./columns.js (shared with db-fetch).

// ── the source query ─────────────────────────────────────────────────────

/**
 * Turn the source inputs into { sql, params, renameInJs }.
 *
 * `renameInJs` is set only where the mapping cannot be expressed as a SELECT
 * alias — which is procedures, and only procedures.
 */
/**
 * WHETHER THIS RUN READS IN ORDER of its window's column.
 *
 * A run that continues from a value ("everything from the copy's highest
 * value on") and writes as it goes leaves, when it is stopped, whatever it
 * got to. Unordered, that is a scatter: the copy's highest value then sits
 * far above rows that never arrived, and the next run starts above them —
 * they are skipped for good. In order, what is left is the oldest rows, so
 * starting from the highest value is exactly right.
 *
 *   ordered false   never
 *   ordered true    always — needs a table or query and ONE window column
 *   empty           when the window has one column and no end, and the run
 *                   is not staged (staged lands whole or not at all) and not
 *                   a Replace (a stopped Replace is redone whole)
 */
function readsInOrder(input, writeMode) {
  var w = input.window;
  var mode = input.mode || (input.table ? 'table' : 'query');
  var oneColumn = Boolean(w && w.column && !(w.columns && w.columns.length));
  if (input.ordered === false) return false;
  if (input.ordered === true) {
    if (mode === 'procedure' || !oneColumn) {
      throw new Error('db-move: ordered needs a table or query and a window with one column — ' +
        'a procedure\'s rows come in its own order, and rows cannot be in the order of several columns at once');
    }
    return true;
  }
  return mode !== 'procedure' && oneColumn && w.to == null && !input.staged && writeMode !== 'replace';
}

function buildSourcePlan(driver, input, opts) {
  var ordered = Boolean(opts && opts.ordered);
  var mode = input.mode || (input.table ? 'table' : 'query');
  var ph = placeholders(input.sourceDbType);
  var mapping = normalizeMapping(input.columns);
  // A window is "on" when it has something to address BY — a column for
  // table/query, or fromParam/toParam for a procedure (see procedurePlan).
  // Checking `column` alone here meant a procedure's window was silently
  // dropped before procedurePlan ever saw it, regardless of fromParam/toParam.
  var win = input.window && (input.window.column || (input.window.columns && input.window.columns.length) ||
    input.window.fromParam || input.window.toParam)
    ? input.window : null;

  if (mode === 'procedure') return procedurePlan(driver, input, mapping, win);

  var selectList = mapping.length
    ? mapping.map(function(c) {
        return driver.quoteIdent(c.from) + ' AS ' + driver.quoteIdent(c.to);
      }).join(', ')
    : '*';

  var from;
  if (mode === 'table') {
    if (!input.table) throw new Error('db-move: mode "table" requires input.table');
    from = (driver.quoteTable || driver.quoteIdent)(input.table);
  } else if (mode === 'query') {
    if (!input.sql) throw new Error('db-move: mode "query" requires input.sql');
    // WRAPPED, so the mapping and the window apply to whatever the caller
    // wrote without this having to parse it. The alias is not decoration —
    // Postgres and MySQL both reject a derived table without one.
    from = '(' + input.sql + ') AS __src';
  } else {
    throw new Error('db-move: unsupported mode "' + mode + '" (use "table", "query" or "procedure")');
  }

  var params = (input.params || []).slice();
  var sql = 'SELECT ' + selectList + ' FROM ' + from;

  // Declared out here, not inside the window branch: a `where` with no window
  // is an ordinary thing to ask for, and `var` would have hoisted the name
  // while leaving it undefined — so the push below threw instead of filtering.
  var clauses = [];

  if (win) {
    // HALF-OPEN: from <= x < to. Closed at both ends would move the boundary
    // row twice — harmless under upsert, a duplicate under append — and
    // consecutive windows are the normal case here, so the boundary is hit
    // every single run rather than occasionally.
    if (win.columns && win.columns.length) {
      // Independent watermarks, OR'd — a row counts as "new" the moment ANY
      // tracked column exceeds its own last-seen max (not a composite tuple
      // tie-break). A column with no watermark yet (null `from` — nothing in
      // the target for it) is left out of the OR entirely rather than forced
      // true/false; if every column is null (a fresh target) the whole group
      // is skipped below, same as the single-column "load everything the
      // first time" case.
      var orParts = [];
      win.columns.forEach(function(c) {
        if (c.from == null) return;
        orParts.push(driver.quoteIdent(c.column) + ' >= ' + ph(params.length));
        params.push(c.from);
      });
      if (orParts.length) clauses.push('(' + orParts.join(' OR ') + ')');
    } else {
      var col = driver.quoteIdent(win.column);
      if (win.from != null) { clauses.push(col + ' >= ' + ph(params.length)); params.push(win.from); }
      if (win.to != null)   { clauses.push(col + ' < '  + ph(params.length)); params.push(win.to); }
    }
  }

  // THE CALLER'S OWN CONDITION, ANDed with the window rather than replacing it.
  //
  // Both are filters on the same rows and both must hold: an incremental run
  // of "department 42 only" means new rows AND that department, never one or
  // the other. Parenthesised because a condition containing OR would otherwise
  // bind loosely and quietly widen the window it was supposed to narrow.
  //
  // NOT parameterised, and this is the same trust boundary mode="query"
  // already sits on: a caller who can write a source SELECT can write a WHERE.
  // What it must never become is a field an END USER types into without that
  // being a deliberate decision — see the note in moveService.
  if (input.where && String(input.where).trim()) {
    clauses.push('(' + String(input.where).trim() + ')');
  }

  if (clauses.length) sql += ' WHERE ' + clauses.join(' AND ');
  if (ordered) sql += ' ORDER BY ' + driver.quoteIdent(win.column);

  return { sql: sql, params: params, renameInJs: null };
}

// normalizeParamValue moved to drivers/db/procedure.js with the rest of the
// call-building — the only caller left was the procedure path, and a second
// copy of "what may be bound" is how two callers start disagreeing about it.
// Re-exported here for anything reaching for it by name.
var normalizeParamValue = procedureCall.normalizeParamValue;

/**
 * A procedure call.
 *
 * Neither the alias nor the WHERE is available: `SELECT … FROM (EXEC p) x` is
 * not a thing in any of the three dialects. So the window has to be handed to
 * the procedure as its own parameters, and the caller has to say which ones
 * those are. If it cannot, this REFUSES — the alternative is pulling the whole
 * result set and filtering it in memory, which costs exactly what incremental
 * was meant to save while looking like it worked.
 */
function procedurePlan(driver, input, mapping, win) {
  if (!input.sql) throw new Error('db-move: mode "procedure" requires input.sql (the procedure name)');

  // ONE implementation of how a procedure is called — including what a window
  // means to one — shared with the db-procedure action. A window here is not a
  // WHERE but two more parameters; the builder owns that rule, and its refusal
  // when they are not named is the same refusal this file used to make itself.
  //
  // returnsRows is always true here and cannot be anything else: a movement
  // exists to move the rows, so on Postgres this is always the set-returning
  // FUNCTION form rather than CALL, which returns nothing a client can read.
  var call;
  try {
    call = procedureCall.buildProcedureCall({
      driver: driver,
      dbType: input.sourceDbType,
      name: input.sql,
      params: input.params,
      window: win,
      returnsRows: true
    });
  } catch (err) {
    // The shared builder does not know whose call this is; the message a user
    // reads should still name the action they ran.
    throw new Error('db-move: ' + err.message);
  }

  return {
    sql: call.sql,
    params: call.params,
    renameInJs: mapping.length ? mapping : null
  };
}

// Schema-qualified quoting moved to drivers/db/procedure.js with the rest of
// the call-building. Still used here for the table/query paths, so it is taken
// from there rather than kept as a second copy.
var quoteQualifiedIdent = procedureCall.quoteQualifiedIdent;


/** Dialect placeholder for bind param n (0-based). */
function placeholders(dbType) {
  if (dbType === 'mysql')  return function()  { return '?'; };
  if (dbType === 'mssql')  return function(n) { return '@p' + n; };
  return function(n) { return '$' + (n + 1); };   // postgres
}

/**
 * Rename keys on the way past — the procedure-only path.
 *
 * Columns NOT in the mapping are dropped rather than passed through: the
 * mapping is the statement of what the target has, and a stray column would
 * either fail the insert or silently widen the table on creation.
 */
async function* renamed(rows, mapping) {
  for await (var row of rows) {
    var out = {};
    for (var i = 0; i < mapping.length; i++) {
      out[mapping[i].to] = row[mapping[i].from];
    }
    yield out;
  }
}

module.exports.readsInOrder = readsInOrder;
module.exports.buildSourcePlan = buildSourcePlan;
