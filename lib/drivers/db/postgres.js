// Postgres driver — thin. SqlQueue owns retries + bisection + abort,
// so the driver just does: connect / query / close, and provides SQL
// builders the uploader composes into batch INSERT statements.
//
// Peer dep: pg (declared in @xeplr/actions/package.json as optional).
//
// Interface every db driver implements:
//
//   requires:                 ['pg']
//   async connect(config)                       → pool
//   async query(pool, sql, params?, { signal?, timeoutMs }?)  → { rows, rowCount, ... }
//   async close(pool)                           → void
//
//   buildCreateTableSql(tableName, columns, primaryKeys?)  → string
//   buildCreateErrorTableSql(tableName)                    → string
//   buildAlterTableAddSql(tableName, columns)              → string[]
//   buildInsertSql(tableName, rows, columns, movementId, primaryKeys?)
//                                                          → { sql, params }
//   async rollbackMovement(pool, tableName, movementId)    → { mainDeleted, errorDeleted }
//
// Type mapping — deliberately narrow to avoid width/precision footguns:
//   string  → TEXT
//   number  → NUMERIC          (integer + float both handled)
//   boolean → BOOLEAN
//   date          → DATE         (the same day — dateValues.js)
//   datetime      → TIMESTAMPTZ  (an instant)
//   localdatetime → TIMESTAMP    (no zone; its digits as they were)
//   object  → JSONB
//   array   → JSONB

var TYPE_MAP = {
  string:   'TEXT',
  number:   'NUMERIC',
  boolean:  'BOOLEAN',
  date:     'DATE',
  datetime: 'TIMESTAMPTZ',
  localdatetime: 'TIMESTAMP',
  object:   'JSONB',
  array:    'JSONB'
};

// Framework-managed columns on every uploader-created table.
var INTERNAL_ID_COL       = '__xeplr_id__';
var INTERNAL_MOVEMENT_COL = '__xeplr_movement_id__';

// READ-ONLY CONNECTIONS — for SQL the caller did not write itself (a report
// preview, a user's query). `connect({ ..., readOnly: true })` makes every
// query and fetchStream on that pool:
//
//   • run inside BEGIN TRANSACTION READ ONLY, always rolled back — a write
//     fails with "cannot execute … in a read-only transaction", and nothing
//     inside the transaction can switch it back to read-write
//   • go over the EXTENDED protocol, which carries exactly one statement — so
//     `…; COMMIT; DROP TABLE t` is refused rather than run after the SELECT
//     (the simple protocol, which pg uses when there are no parameters, runs
//     every statement in the string)
async function connect(config) {
  var pg = require('pg');
  var pool = new pg.Pool({
    host:     config.host || 'localhost',
    port:     config.port || 5432,
    user:     config.user,
    password: config.password,
    database: config.database,
    max:      config.maxConnections || 10,
    // THE ZONELESS TYPES COME BACK AS TEXT. node-pg turns a `date` and a
    // `timestamp` into a JS Date read in THIS PROCESS's zone, so the same row
    // read on a server in India and one in New York came back as two
    // different instants — and a date a day apart. As text they are exactly
    // the digits stored. `timestamptz` (1184) is a real instant and stays a
    // Date.
    types: { getTypeParser: function(oid, format) {
      if (oid === 1082 || oid === 1114) return function(text) { return text; };
      return pg.types.getTypeParser(oid, format);
    } }
  });
  if (config.readOnly) pool.__xeplrReadOnly = true;
  return pool;
}

async function close(pool) {
  if (pool) await pool.end();
}

// ── STOPPING A QUERY (stop.js) ─────────────────────────────────────────────
// A stop is pg_cancel_backend(<its backend's pid>), sent on a connection of
// its own: the pool's may all be busy — quite possibly with the very queries
// being stopped — and a cancel that waits for a free one never arrives. The
// time limit is statement_timeout, so Postgres enforces it even if this
// process dies; our own timer, a little later, is only the backstop.
var stop = require('./stop');
var foreignKeys = require('./foreignKeys');
var describe = require('./describe');
var QUERY_CANCELED = '57014';
var BACKSTOP_MS = 2000;

/** Cancel whatever `pid` is running, from a connection of its own. */
async function cancelBackend(pool, pid) {
  var pg = require('pg');
  var o = pool.options || {};
  var c = new pg.Client({ host: o.host, port: o.port, user: o.user, password: o.password, database: o.database, connectionTimeoutMillis: 5000 });
  try {
    await c.connect();
    await c.query('SELECT pg_cancel_backend($1)', [pid]);
  } finally {
    await c.end().catch(function() {});
  }
}

/**
 * Watch one checked-out client's query for `opts` (signal, timeoutMs).
 * `cancelled` is the pending cancel, awaited before the client goes back.
 */
function watchClient(pool, client, opts) {
  var limit = stop.limitOf(opts.timeoutMs);
  var state = { cancelled: null, limit: limit };
  state.w = stop.watch(opts.signal, limit ? limit + BACKSTOP_MS : 0, function() {
    state.cancelled = cancelBackend(pool, client.processID).catch(function() { /* it finished first, or the server is gone */ });
  });
  return state;
}

/** The error to reject with: ours when we stopped it, the time limit when Postgres did. */
function stopReason(state, err) {
  if (state.w.why()) return state.w.why();
  if (err && err.code === QUERY_CANCELED && state.limit) return stop.timeoutError(state.limit);
  return err;
}

/** Give the client back — destroyed when a query on it was stopped, so no half-cancelled state is reused. */
async function giveBack(state, client) {
  state.w.done();
  if (state.cancelled) await state.cancelled;
  client.release(state.w.why() ? true : undefined);
}

// `columns` is the query's OUTPUT COLUMNS, which the server describes whether
// or not any row matched. Callers that need the shape of a result — a report
// listing its columns, say — must not have to infer it from the first row,
// because a query returning nothing still has columns.
//
// Attached to pg's own Result rather than wrapping it: callers already treat
// this as the canonical shape the other drivers normalize TO, so replacing
// the object risks dropping a property something else reads.
async function query(pool, sql, params, opts) {
  opts = opts || {};
  stop.throwIfStopped(opts.signal);
  var result;
  var limit = stop.limitOf(opts.timeoutMs);
  if (pool.__xeplrReadOnly || opts.signal || limit) {
    var readOnly = Boolean(pool.__xeplrReadOnly);
    var client = await pool.connect();
    var state = watchClient(pool, client, opts);
    try {
      // Read-only: inside its own transaction, the limit with it (LOCAL).
      // Otherwise the statement runs as it always did — no transaction added,
      // which some statements refuse — and the limit is on the session until
      // it is reset below.
      if (readOnly) await client.query('BEGIN TRANSACTION READ ONLY');
      if (limit) await client.query((readOnly ? 'SET LOCAL' : 'SET') + ' statement_timeout = ' + limit);
      result = await client.query(readOnly ? { text: sql, values: params || [], queryMode: 'extended' } : sql, readOnly ? undefined : (params || []));
    } catch (err) {
      throw stopReason(state, err);
    } finally {
      if (!state.w.why()) {
        try {
          if (readOnly) await client.query('ROLLBACK');
          else if (limit) await client.query('RESET statement_timeout');
        } catch (_) { /* the connection is released either way */ }
      }
      await giveBack(state, client);
    }
  } else {
    result = await pool.query(sql, params || []);
  }
  result.columns = (result.fields || []).map(function(f) { return f.name; });
  return result;
}

function toPgType(type) { return TYPE_MAP[type] || 'TEXT'; }

// Dates and times: one shared rule for every driver (dateValues.js).
var dateValues = require('./dateValues');
var toDateOnly = dateValues.toDateOnly;


// Double-quote a Postgres identifier, escaping embedded quotes.
function quoteIdent(name) {
  return '"' + String(name).replace(/"/g, '""') + '"';
}

// Build the CREATE TABLE IF NOT EXISTS statement.
//   columns     — [{ name, type }]
//   primaryKeys — optional; realized as a UNIQUE INDEX (see buildUpsertIndexSql)
//                 so __xeplr_id__ stays the framework PK.
function buildCreateTableSql(tableName, columns, _primaryKeys) {
  var defs = [];
  defs.push(quoteIdent(INTERNAL_ID_COL)       + ' BIGSERIAL PRIMARY KEY');
  defs.push(quoteIdent(INTERNAL_MOVEMENT_COL) + ' TEXT NOT NULL');
  for (var i = 0; i < columns.length; i++) {
    var c = columns[i];
    defs.push(quoteIdent(c.name) + ' ' + toPgType(c.type));
  }
  return 'CREATE TABLE IF NOT EXISTS ' + quoteIdent(tableName) +
         ' (\n  ' + defs.join(',\n  ') + '\n)';
}

function buildCreateErrorTableSql(tableName) {
  var errTable = tableName + '_import_errors';
  return 'CREATE TABLE IF NOT EXISTS ' + quoteIdent(errTable) + ' (\n' +
    '  ' + quoteIdent(INTERNAL_ID_COL) + ' BIGSERIAL PRIMARY KEY,\n' +
    '  movement_id TEXT NOT NULL,\n' +
    '  row_num INTEGER,\n' +
    '  error_description TEXT,\n' +
    '  underlying_sql TEXT,\n' +
    '  raw_row JSONB,\n' +
    '  recorded_at TIMESTAMPTZ DEFAULT NOW()\n' +
    ')';
}

// Optional UNIQUE INDEX for UPSERT conflict-target when primaryKeys given.
function buildUpsertIndexSql(tableName, primaryKeys) {
  if (!primaryKeys || primaryKeys.length === 0) return null;
  var idxName = tableName + '_upsert_uniq';
  var cols = primaryKeys.map(quoteIdent).join(', ');
  return 'CREATE UNIQUE INDEX IF NOT EXISTS ' + quoteIdent(idxName) +
         ' ON ' + quoteIdent(tableName) + ' (' + cols + ')';
}

// One ALTER TABLE ADD COLUMN IF NOT EXISTS per new column — idempotent.
function buildAlterTableAddSql(tableName, columns) {
  return columns.map(function(c) {
    return 'ALTER TABLE ' + quoteIdent(tableName) +
           ' ADD COLUMN IF NOT EXISTS ' + quoteIdent(c.name) + ' ' + toPgType(c.type);
  });
}

// Bulk INSERT for a batch of rows. Emits parameterized SQL — values are
// never concatenated into the SQL string. Auto-adds __xeplr_movement_id__
// to every row. UPSERT if primaryKeys supplied.
function buildInsertSql(tableName, rows, columns, movementId, primaryKeys) {
  var colNames = columns.map(function(c) { return c.name; });
  var allCols  = [INTERNAL_MOVEMENT_COL].concat(colNames);

  var params = [];
  var groups = [];
  var idx = 1;

  for (var r = 0; r < rows.length; r++) {
    var row = rows[r];
    var placeholders = ['$' + idx];
    params.push(movementId); idx++;
    for (var c = 0; c < colNames.length; c++) {
      placeholders.push('$' + idx);
      params.push(coerceValue(row[colNames[c]], columns[c].type));
      idx++;
    }
    groups.push('(' + placeholders.join(',') + ')');
  }

  var sql = 'INSERT INTO ' + quoteIdent(tableName) +
            ' (' + allCols.map(quoteIdent).join(', ') + ') VALUES ' + groups.join(',');

  if (primaryKeys && primaryKeys.length > 0) {
    // Non-PK user columns get updated. __xeplr_movement_id__ ALWAYS updates
    // on conflict — otherwise the latest movement can silently modify a row
    // it doesn't own on paper, and rollback would miss it.
    var updateCols = colNames.filter(function(c) { return primaryKeys.indexOf(c) === -1; });
    var setColumns = updateCols.concat([INTERNAL_MOVEMENT_COL]);
    var setClause = setColumns.map(function(c) {
      return quoteIdent(c) + ' = EXCLUDED.' + quoteIdent(c);
    }).join(', ');
    sql += ' ON CONFLICT (' + primaryKeys.map(quoteIdent).join(', ') +
           ') DO UPDATE SET ' + setClause;
  }

  return { sql: sql, params: params };
}

// Coerce a JS value to the target column's effective type. The uploader
// passes the RECONCILED column type here (target's type wins), so this
// function's job is to widen/narrow the JS value to fit.
//
// Failures aren't thrown — mismatched values (e.g. "abc" going into a
// number column) pass through unchanged, PG rejects them, and SqlQueue's
// bisection isolates the offending row into the error table.
function coerceValue(v, type) {
  if (v === undefined || v === null) return null;

  switch (type) {
    case 'string':
      // "String wins" widening: TEXT columns accept everything.
      if (v instanceof Date)         return v.toISOString();
      if (Array.isArray(v))          return JSON.stringify(v);
      if (typeof v === 'object')     return JSON.stringify(v);
      return String(v);

    case 'number':
      if (typeof v === 'number')     return v;
      if (typeof v === 'string') {
        var n = Number(v);
        return isNaN(n) ? v : n;     // non-numeric string → let PG reject
      }
      return v;

    case 'boolean':
      if (typeof v === 'boolean')    return v;
      if (typeof v === 'string') {
        var lower = v.toLowerCase().trim();
        if (lower === 'true'  || lower === '1' || lower === 'yes' || lower === 'y') return true;
        if (lower === 'false' || lower === '0' || lower === 'no'  || lower === 'n') return false;
      }
      if (typeof v === 'number')     return v !== 0;
      return v;                       // let PG reject

    case 'date':
      return toDateOnly(v);

    case 'datetime':
      return dateValues.toInstantIso(v);

    case 'localdatetime':
      return dateValues.toLocalDateTime(v);

    case 'object':
    case 'array':
      if (typeof v === 'string') return v;   // assume valid JSON string
      return JSON.stringify(v);

    default:
      return v;
  }
}

// Native data_type → logical type, for reconcile. Shared with the reconcile
// module so the mapping lives in one place; exposed here so the uploader can
// call driver.dataTypeToLogical uniformly across all dialects.
var pgDataTypeToLogical = require('../../uploader/reconcile').pgDataTypeToLogical;
function dataTypeToLogical(dataType) { return pgDataTypeToLogical(dataType); }

// Idempotently ensure __xeplr_movement_id__ exists on a (possibly pre-existing)
// target table. Same operation the uploader used to inline; kept here so every
// driver exposes the same async ensure interface.
async function ensureMovementColumn(pool, tableName) {
  await pool.query(
    'ALTER TABLE ' + quoteIdent(tableName) +
    ' ADD COLUMN IF NOT EXISTS ' + quoteIdent(INTERNAL_MOVEMENT_COL) + ' TEXT'
  );
}

// Idempotently ensure the UNIQUE index that backs ON CONFLICT.
async function ensureUpsertIndex(pool, tableName, primaryKeys) {
  var sql = buildUpsertIndexSql(tableName, primaryKeys);
  if (sql) await pool.query(sql);
}

// Query the target table's actual column set. Returns [{name, dataType, udtName}]
// in ordinal-position order. Empty array if the table doesn't exist.
async function getTableSchema(pool, tableName, schema, opts) {
  var r = await query(pool,
    "SELECT column_name, data_type, udt_name, character_maximum_length, is_nullable, column_default, is_identity " +
    "FROM information_schema.columns " +
    "WHERE table_schema = $2 AND table_name = $1 " +
    "ORDER BY ordinal_position",
    [tableName, schema || 'public'],
    opts
  );
  return r.rows.map(function(row) {
    return { name: row.column_name, dataType: row.data_type, udtName: row.udt_name,
      maxLength: row.character_maximum_length == null ? null : Number(row.character_maximum_length),
      nullable: row.is_nullable === 'YES', hasDefault: row.column_default != null || row.is_identity === 'YES' };
  });
}

// Table/view/procedure listing — used by the db-list-* actions. All three
// default to the 'public' schema (Postgres's default search_path entry),
// same fallback getTableSchema already uses.
async function listTables(pool, schema, opts) {
  var r = await query(pool,
    "SELECT table_name FROM information_schema.tables " +
    "WHERE table_schema = $1 AND table_type = 'BASE TABLE' ORDER BY table_name",
    [schema || 'public'],
    opts
  );
  return r.rows.map(function(row) { return row.table_name; });
}

// Foreign keys between this schema's tables — see foreignKeys.js.
async function listForeignKeys(pool, schema) {
  var r = await pool.query(
    'SELECT c.conname AS name, t.relname AS "table", rt.relname AS "refTable", ' +
    'a.attname AS "column", ra.attname AS "refColumn" ' +
    'FROM pg_constraint c ' +
    'JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace ' +
    'JOIN pg_class rt ON rt.oid = c.confrelid JOIN pg_namespace rn ON rn.oid = rt.relnamespace ' +
    'CROSS JOIN LATERAL unnest(c.conkey, c.confkey) WITH ORDINALITY AS k(col, refcol, ord) ' +
    'JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.col ' +
    'JOIN pg_attribute ra ON ra.attrelid = c.confrelid AND ra.attnum = k.refcol ' +
    "WHERE c.contype = 'f' AND n.nspname = $1 AND rn.nspname = $1 " +
    'ORDER BY t.relname, c.conname, k.ord',
    [schema || 'public']
  );
  return foreignKeys.group(r.rows);
}

// The whole database in two reads — see describe.js. Every schema except
// the system ones unless `schema` (not only public: a digest of one schema
// would hide tables a question may need); a partitioned table once, not each
// partition; descriptions are COMMENT ON.
async function describeDatabase(pool, schema) {
  var cols = await pool.query(
    'SELECT n.nspname AS "schema", c.relname AS "table", a.attname AS "column", ' +
    'format_type(a.atttypid, a.atttypmod) AS "dataType", NOT a.attnotnull AS nullable, ' +
    "obj_description(c.oid, 'pg_class') AS \"tableDescription\", col_description(c.oid, a.attnum) AS description, " +
    'EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.oid AND i.indisprimary AND a.attnum = ANY(i.indkey)) AS "primaryKey" ' +
    'FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace ' +
    'JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped ' +
    "WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition " +
    "AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_toast%' AND n.nspname NOT LIKE 'pg\\_temp%' " +
    'AND ($1::text IS NULL OR n.nspname = $1) ' +
    'ORDER BY n.nspname, c.relname, a.attnum',
    [schema || null]
  );
  var fks = await pool.query(
    'SELECT c.conname AS name, n.nspname AS "schema", t.relname AS "table", rn.nspname AS "refSchema", rt.relname AS "refTable", ' +
    'a.attname AS "column", ra.attname AS "refColumn" ' +
    'FROM pg_constraint c ' +
    'JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace ' +
    'JOIN pg_class rt ON rt.oid = c.confrelid JOIN pg_namespace rn ON rn.oid = rt.relnamespace ' +
    'CROSS JOIN LATERAL unnest(c.conkey, c.confkey) WITH ORDINALITY AS k(col, refcol, ord) ' +
    'JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.col ' +
    'JOIN pg_attribute ra ON ra.attrelid = c.confrelid AND ra.attnum = k.refcol ' +
    "WHERE c.contype = 'f' AND NOT t.relispartition AND ($1::text IS NULL OR n.nspname = $1) " +
    'ORDER BY n.nspname, t.relname, c.conname, k.ord',
    [schema || null]
  );
  return describe.assemble(cols.rows, fks.rows);
}


async function listViews(pool, schema) {
  var r = await pool.query(
    "SELECT table_name FROM information_schema.views " +
    "WHERE table_schema = $1 ORDER BY table_name",
    [schema || 'public']
  );
  return r.rows.map(function(row) { return row.table_name; });
}

// routine_type='PROCEDURE' only (true CREATE PROCEDURE, PG11+) — deliberately
// excludes FUNCTION so this lines up with what "procedures" means on the
// other two dialects, which have no separate function/procedure distinction
// in this listing.
async function listProcedures(pool, schema) {
  var r = await pool.query(
    "SELECT routine_name FROM information_schema.routines " +
    "WHERE routine_schema = $1 AND routine_type = 'PROCEDURE' ORDER BY routine_name",
    [schema || 'public']
  );
  return r.rows.map(function(row) { return row.routine_name; });
}

// Stream a result set WITHOUT buffering it in memory — the read primitive
// db-fetch composes. Uses a server-side cursor (DECLARE/FETCH) on a dedicated
// checked-out client, so PG holds the result set and we pull it `batchSize`
// rows at a time. The async generator naturally applies backpressure: the next
// FETCH only fires when the consumer asks for more.
//
//   opts: { sql, params?, batchSize?, signal?, timeoutMs? }  →  async iterable<row>
//
// A GROUP BY or ORDER BY is worked out in full by the FIRST FETCH, which can
// take minutes — so a stop must cancel that FETCH in Postgres, not wait for
// it to come back. timeoutMs is per statement (each FETCH), as Postgres
// counts it.
async function* fetchStream(pool, opts) {
  stop.throwIfStopped(opts.signal);
  var batchSize = Math.max(1, parseInt(opts.batchSize || 1000, 10));
  var limit = stop.limitOf(opts.timeoutMs);
  var client = await pool.connect();
  var state = watchClient(pool, client, opts);
  var declared = false;
  try {
    var readOnly = Boolean(pool.__xeplrReadOnly);
    await client.query(readOnly ? 'BEGIN TRANSACTION READ ONLY' : 'BEGIN');
    if (limit) await client.query('SET LOCAL statement_timeout = ' + limit);
    // Extended protocol when read-only: one statement, so the caller's SQL
    // cannot close the cursor declaration and carry on with its own.
    await client.query(readOnly
      ? { text: 'DECLARE __xeplr_fetch_cur NO SCROLL CURSOR FOR ' + opts.sql, values: opts.params || [], queryMode: 'extended' }
      : 'DECLARE __xeplr_fetch_cur NO SCROLL CURSOR FOR ' + opts.sql, readOnly ? undefined : (opts.params || []));
    declared = true;
    while (true) {
      if (state.w.why()) throw state.w.why();
      var res = await client.query('FETCH FORWARD ' + batchSize + ' FROM __xeplr_fetch_cur');
      if (res.rows.length === 0) break;
      for (var i = 0; i < res.rows.length; i++) yield res.rows[i];
    }
  } catch (err) {
    throw stopReason(state, err);
  } finally {
    if (!state.w.why()) {
      try { if (declared) await client.query('CLOSE __xeplr_fetch_cur'); } catch (_) {}
      try { await client.query(pool.__xeplrReadOnly ? 'ROLLBACK' : 'COMMIT'); } catch (_) {}
    }
    await giveBack(state, client);
  }
}

// Delete all rows for a movement across main + error tables.
// Error table might not exist yet (movement failed before first batch) —
// swallow those errors silently.
async function rollbackMovement(pool, tableName, movementId) {
  var errTable = tableName + '_import_errors';
  var result = { mainDeleted: 0, errorDeleted: 0 };

  var r1 = await pool.query(
    'DELETE FROM ' + quoteIdent(tableName) +
    ' WHERE ' + quoteIdent(INTERNAL_MOVEMENT_COL) + ' = $1',
    [movementId]
  );
  result.mainDeleted = r1.rowCount || 0;

  try {
    var r2 = await pool.query(
      'DELETE FROM ' + quoteIdent(errTable) + ' WHERE movement_id = $1',
      [movementId]
    );
    result.errorDeleted = r2.rowCount || 0;
  } catch (err) {
    if (err.code !== '42P01') throw err;   // 42P01 = relation does not exist
  }

  return result;
}

/**
 * A zoned date-time column that holds zoneless values, retyped to zoneless with
 * the same digits (read in UTC — how they were written). See the uploader's
 * bootstrap for when this runs.
 */
function buildRetypeToLocalDateTimeSql(tableName, column) {
  return 'ALTER TABLE ' + quoteIdent(tableName) + ' ALTER COLUMN ' + quoteIdent(column) + ' TYPE timestamp USING ' + quoteIdent(column) + " AT TIME ZONE 'UTC'";
}

// STAGED REPLACE — see staging.js. LIKE brings NOT NULL, defaults and CHECKs,
// so a row the target would refuse is refused while it is staged; indexes stay
// behind (a whole-table replace matches no keys).
var staged = require('./staging').stagingFor({
  name: 'postgres', quoteIdent: quoteIdent, query: query,
  dropTableSql: function(t) { return 'DROP TABLE IF EXISTS ' + t; },
  createStagingSql: function(t, s) { return ['CREATE TABLE ' + s + ' (LIKE ' + t + ' INCLUDING DEFAULTS INCLUDING CONSTRAINTS)']; },
  placeholder: function(n) { return '$' + (n + 1); },
  // ON CONFLICT on the upsert's unique index; one staged row per key, or
  // Postgres refuses to change the same row twice in one statement.
  upsertFromStagingSql: function(t, s, colNames, keys) {
    var cols = colNames.map(quoteIdent).join(', ');
    var set = colNames.filter(function(c) { return keys.indexOf(c) === -1; }).map(function(c) {
      return quoteIdent(c) + ' = EXCLUDED.' + quoteIdent(c);
    }).join(', ');
    return 'INSERT INTO ' + t + ' (' + cols + ') ' + require('./staging').onePerKey(s, colNames, keys, quoteIdent, 'ctid DESC') +
      ' ON CONFLICT (' + keys.map(quoteIdent).join(', ') + ') DO UPDATE SET ' + set;
  },
  filesLedgerSql: function(l) {
    return 'CREATE TABLE IF NOT EXISTS ' + l + ' (target_table text, source_type text, file_path text, file_size bigint, ' +
      'file_modified text, movement_id text, loaded_at timestamptz)';
  },
  nowSql: 'now()',
  transaction: async function(pool, fn) {
    var client = await pool.connect();
    try {
      await client.query('BEGIN');
      var out = await fn(async function(sql, params) { return (await client.query(sql, params || [])).rowCount || 0; },
        async function(sql, params) { return (await client.query(sql, params || [])).rows; });
      await client.query('COMMIT');
      return out;
    } catch (err) {
      await client.query('ROLLBACK').catch(function() {});
      throw err;
    } finally {
      client.release();
    }
  }
});

// Rows the database refused, into <table>_import_errors — one builder for every dialect.
var errorRows = require('./errorRows');
var placeholders = require('./procedure').placeholders;

module.exports = {
  prepareStaging: staged.prepareStaging,
  dropStaging:    staged.dropStaging,
  mergeStaged:    staged.mergeStaged,
  // For the versions plug-in (uploader/versions.js).
  versionsDialect: staged.dialect,
  buildRetypeToLocalDateTimeSql: buildRetypeToLocalDateTimeSql,
  requires: ['pg'],

  // Connection lifecycle
  connect: connect,
  query:   query,
  close:   close,

  // SQL builders (called by uploader — pure functions, no DB access)
  toPgType:                toPgType,
  dataTypeToLogical:       dataTypeToLogical,
  quoteIdent:              quoteIdent,
  buildCreateTableSql:     buildCreateTableSql,
  buildCreateErrorTableSql:buildCreateErrorTableSql,
  buildInsertErrorRowsSql: function(tableName, movementId, entries) {
    return errorRows.buildInsertErrorRowsSql(quoteIdent, placeholders('postgres'), tableName, movementId, entries);
  },
  buildUpsertIndexSql:     buildUpsertIndexSql,
  buildAlterTableAddSql:   buildAlterTableAddSql,
  coerceValue:             coerceValue,
  buildInsertSql:          buildInsertSql,

  // Idempotent DDL helpers (async — uniform across all dialect drivers)
  ensureMovementColumn: ensureMovementColumn,
  ensureUpsertIndex:    ensureUpsertIndex,

  // Introspection (used by uploader.reconcile + the db-list-* actions)
  getTableSchema:  getTableSchema,
  listTables:      listTables,
  listForeignKeys: listForeignKeys,
  describeDatabase: describeDatabase,
  listViews:       listViews,
  listProcedures:  listProcedures,

  // Streaming read primitive (used by db-fetch)
  fetchStream: fetchStream,

  // Rollback helper
  rollbackMovement: rollbackMovement,

  // Constants
  INTERNAL_ID_COL:       INTERNAL_ID_COL,
  INTERNAL_MOVEMENT_COL: INTERNAL_MOVEMENT_COL
};
