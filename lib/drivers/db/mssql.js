// MS SQL Server driver — parity with db/postgres.js. SqlQueue owns retries +
// bisection + abort, so the driver just does connect / query / close and
// provides the SQL builders the uploader composes into batch INSERTs.
//
// Peer dep: mssql (declared optional in @xeplr/actions/package.json).
//
// Dialect differences from Postgres worth calling out:
//   • Placeholders are named `@p0, @p1, …` (0-based, matching the order
//     buildInsertSql pushes params). query() binds them via request.input.
//   • Identifiers are bracket-quoted: [name] (embedded ] doubled).
//   • No `CREATE TABLE IF NOT EXISTS` / `IF NOT EXISTS` on index/column, so we
//     guard with `IF OBJECT_ID(...) IS NULL` / `IF COL_LENGTH(...) IS NULL` /
//     `IF NOT EXISTS (SELECT … sys.indexes …)` — all single-batch statements.
//   • The mssql package returns `{ recordset, rowsAffected }` — query()
//     normalizes it to the Postgres-shaped `{ rows, rowCount }`.
//   • HARD LIMIT: SQL Server allows max 2100 parameters per statement AND max
//     1000 rows per multi-row VALUES. maxParams=2000 keeps BOTH satisfied
//     (worst case: 1 user col → 2 params/row → 1000 rows).
//
// Type mapping — deliberately narrow, mirroring the Postgres driver's intent:
//   string  → NVARCHAR(MAX)
//   number  → DECIMAL(38,10)   (38 is SQL Server's max precision; > 10
//                               fractional digits are rounded)
//   boolean → BIT
//   date          → DATE       (the same day — dateValues.js)
//   datetime      → DATETIME2  (an instant, written in UTC)
//   localdatetime → DATETIME2  (no zone; its digits as they were)
//   object  → NVARCHAR(MAX)    (SQL Server has no native JSON type)
//   array   → NVARCHAR(MAX)

var TYPE_MAP = {
  string:   'NVARCHAR(MAX)',
  number:   'DECIMAL(38,10)',
  boolean:  'BIT',
  date:     'DATE',
  datetime: 'DATETIME2',
  localdatetime: 'DATETIME2',
  object:   'NVARCHAR(MAX)',
  array:    'NVARCHAR(MAX)'
};

// INFORMATION_SCHEMA DATA_TYPE (lowercase) → our logical types, for reconcile.
var NATIVE_TO_LOGICAL = {
  varchar: 'string', nvarchar: 'string', char: 'string', nchar: 'string',
  text: 'string', ntext: 'string', uniqueidentifier: 'string', xml: 'string',
  int: 'number', bigint: 'number', smallint: 'number', tinyint: 'number',
  decimal: 'number', numeric: 'number', float: 'number', real: 'number',
  money: 'number', smallmoney: 'number',
  bit: 'boolean',
  // No zone: copied as their digits (dateValues.js). datetimeoffset is an
  // instant.
  datetime: 'localdatetime', datetime2: 'localdatetime', smalldatetime: 'localdatetime',
  // 'date' maps to its OWN logical type — see reconcile.js.
  date: 'date', time: 'datetime', datetimeoffset: 'datetime'
};


// Dates and times: one shared rule for every driver (dateValues.js).
var dateValues = require('./dateValues');
var foreignKeys = require('./foreignKeys');
var describe = require('./describe');

var INTERNAL_ID_COL       = '__xeplr_id__';
var INTERNAL_MOVEMENT_COL = '__xeplr_movement_id__';

// See header note — 2000 satisfies both the 2100-param and 1000-row caps.
var MAX_PARAMS = 2000;

async function connect(config) {
  var sql = require('mssql');
  var pool = new sql.ConnectionPool({
    server:   config.host || config.server || 'localhost',
    port:     config.port || 1433,
    user:     config.user,
    password: config.password,
    database: config.database,
    pool:     { max: config.maxConnections || 10 },
    options:  Object.assign(
      { encrypt: true, trustServerCertificate: true },
      // readOnly: ApplicationIntent=ReadOnly — routed to a readable secondary
      // where there is one. It is NOT enforcement: SQL Server runs a whole
      // batch and has no session-level read-only mode, so SQL the caller did
      // not write needs a login that can only read (db_datareader). See README.
      config.readOnly ? { readOnlyIntent: true } : {},
      config.options || {},
      // PINNED, after the caller's options: a zoneless datetime/date comes
      // back with its digits in the Date's UTC fields, whatever zone this
      // process is in. It was the library's default, which a default change
      // or a caller's `useUTC: false` would have silently undone.
      { useUTC: true }
    )
  });
  await pool.connect();
  return pool;
}

async function close(pool) {
  if (pool) await pool.close();
}

// ── STOPPING A QUERY (stop.js) ─────────────────────────────────────────────
// A stop is request.cancel(): an ATTENTION sent on the query's own
// connection, which SQL Server answers by abandoning the batch. SQL Server
// has no per-statement time limit of its own, so the limit is a timer here
// that cancels the same way.
var stop = require('./stop');

// Bind params as @p0..@pN and normalize `{ recordset, rowsAffected }` to
// Postgres shape. NOTE: mssql infers the SQL type from each JS value; a null
// with no sibling non-null value in the batch falls back to NVARCHAR, which is
// fine for our INSERTs since the column type is already declared.
async function query(pool, sql, params, opts) {
  opts = opts || {};
  stop.throwIfStopped(opts.signal);
  var request = pool.request();
  params = params || [];
  for (var i = 0; i < params.length; i++) {
    request.input('p' + i, params[i]);
  }
  var w = stop.watch(opts.signal, opts.timeoutMs, function() { request.cancel(); });
  var r;
  try {
    r = await request.query(sql);
  } catch (err) {
    throw w.why() || err;
  } finally {
    w.done();
  }
  var rows = r.recordset || [];
  var rowCount = Array.isArray(r.rowsAffected)
    ? r.rowsAffected.reduce(function(a, b) { return a + b; }, 0)
    : rows.length;
  // recordset.columns is present on an EMPTY recordset too — mssql describes
  // the result's shape independently of how many rows matched, which is
  // exactly what a caller listing a query's columns needs. It's keyed by name
  // with an `index`, so sort by that to keep the SELECT's own order.
  var meta = (r.recordset && r.recordset.columns) || {};
  var columns = Object.keys(meta).sort(function(a, b) { return meta[a].index - meta[b].index; });
  return { rows: rows, rowCount: rowCount, columns: columns };
}

function toMssqlType(type) { return TYPE_MAP[type] || 'NVARCHAR(MAX)'; }

function dataTypeToLogical(dataType) {
  return NATIVE_TO_LOGICAL[String(dataType).toLowerCase()] || 'string';
}

// Bracket-quote a SQL Server identifier, escaping embedded closing brackets.
function quoteIdent(name) {
  return '[' + String(name).replace(/]/g, ']]') + ']';
}

// A source table to read FROM: "Schema.Table" (as listTables names a table
// outside the default schema) is two names, [Schema].[Table]; a bare name is
// one. Only for reading a table someone picked — tables we create keep
// quoteIdent, so a dot in a name we chose is never split.
function quoteTable(name) {
  var text = String(name);
  var dot = text.indexOf('.');
  if (dot <= 0) return quoteIdent(text);
  return quoteIdent(text.slice(0, dot)) + '.' + quoteIdent(text.slice(dot + 1));
}

// A string literal for use inside OBJECT_ID(N'…') / COL_LENGTH — single quotes
// doubled. NOT for values (those are always parameterized).
function quoteLiteral(s) {
  return "N'" + String(s).replace(/'/g, "''") + "'";
}

function buildCreateTableSql(tableName, columns, primaryKeys) {
  var defs = [];
  defs.push(quoteIdent(INTERNAL_ID_COL)       + ' BIGINT IDENTITY(1,1) PRIMARY KEY');
  defs.push(quoteIdent(INTERNAL_MOVEMENT_COL) + ' NVARCHAR(255) NOT NULL');
  for (var i = 0; i < columns.length; i++) {
    defs.push(quoteIdent(columns[i].name) + ' ' + columnDef(columns[i], primaryKeys));
  }
  return 'IF OBJECT_ID(' + quoteLiteral(tableName) + ", 'U') IS NULL\n" +
         'CREATE TABLE ' + quoteIdent(tableName) +
         ' (\n  ' + defs.join(',\n  ') + '\n)';
}

// A string PK column can't be NVARCHAR(MAX) — SQL Server rejects LOB types as
// index key columns. UPSERT's MERGE needs a UNIQUE index on the PK cols, so
// bound PK string columns to NVARCHAR(255) (510 bytes; composite keys stay
// under the nonclustered-index key limit). Pre-create the table with a wider
// bounded NVARCHAR if your keys are longer.
function columnDef(col, primaryKeys) {
  if (col.type === 'string' && primaryKeys && primaryKeys.indexOf(col.name) !== -1) {
    return 'NVARCHAR(255)';
  }
  return toMssqlType(col.type);
}

function buildCreateErrorTableSql(tableName) {
  var errTable = tableName + '_import_errors';
  return 'IF OBJECT_ID(' + quoteLiteral(errTable) + ", 'U') IS NULL\n" +
    'CREATE TABLE ' + quoteIdent(errTable) + ' (\n' +
    '  ' + quoteIdent(INTERNAL_ID_COL) + ' BIGINT IDENTITY(1,1) PRIMARY KEY,\n' +
    '  movement_id NVARCHAR(255) NOT NULL,\n' +
    '  row_num INT,\n' +
    '  error_description NVARCHAR(MAX),\n' +
    '  underlying_sql NVARCHAR(MAX),\n' +
    '  raw_row NVARCHAR(MAX),\n' +
    '  recorded_at DATETIME2 DEFAULT SYSUTCDATETIME()\n' +
    ')';
}

// One guarded `ALTER TABLE ADD` per column — idempotent via COL_LENGTH.
// (SQL Server uses `ADD`, not `ADD COLUMN`.)
function buildAlterTableAddSql(tableName, columns) {
  return columns.map(function(c) {
    return 'IF COL_LENGTH(' + quoteLiteral(tableName) + ', ' + quoteLiteral(c.name) + ') IS NULL\n' +
           'ALTER TABLE ' + quoteIdent(tableName) +
           ' ADD ' + quoteIdent(c.name) + ' ' + toMssqlType(c.type);
  });
}

// Bulk INSERT (UPSERT via MERGE when primaryKeys given). Parameterized with
// @p0..@pN; values never concatenated into SQL.
function buildInsertSql(tableName, rows, columns, movementId, primaryKeys) {
  var colNames = columns.map(function(c) { return c.name; });
  var allCols  = [INTERNAL_MOVEMENT_COL].concat(colNames);

  var params = [];
  var groups = [];
  var idx = 0;

  for (var r = 0; r < rows.length; r++) {
    var row = rows[r];
    var placeholders = ['@p' + idx];
    params.push(movementId); idx++;
    for (var c = 0; c < colNames.length; c++) {
      placeholders.push('@p' + idx);
      params.push(coerceValue(row[colNames[c]], columns[c].type));
      idx++;
    }
    groups.push('(' + placeholders.join(',') + ')');
  }

  var quotedCols = allCols.map(quoteIdent);

  if (primaryKeys && primaryKeys.length > 0) {
    return { sql: buildMergeSql(tableName, quotedCols, colNames, groups, primaryKeys), params: params };
  }

  var sql = 'INSERT INTO ' + quoteIdent(tableName) +
            ' (' + quotedCols.join(', ') + ') VALUES ' + groups.join(',');
  return { sql: sql, params: params };
}

// UPSERT for SQL Server. There is no ON CONFLICT / ON DUPLICATE KEY — MERGE is
// the portable primitive. Source rows come from a VALUES table constructor.
function buildMergeSql(tableName, quotedCols, colNames, valueGroups, primaryKeys) {
  var target = quoteIdent(tableName);
  var srcCols = quotedCols.join(', ');

  var onClause = primaryKeys.map(function(pk) {
    return 'T.' + quoteIdent(pk) + ' = S.' + quoteIdent(pk);
  }).join(' AND ');

  // Non-PK user columns update on match. __xeplr_movement_id__ ALWAYS updates
  // so the latest movement "owns" the row and rollback finds it.
  var updateCols = colNames.filter(function(c) { return primaryKeys.indexOf(c) === -1; });
  var setColumns = updateCols.concat([INTERNAL_MOVEMENT_COL]);
  var setClause = setColumns.map(function(c) {
    return 'T.' + quoteIdent(c) + ' = S.' + quoteIdent(c);
  }).join(', ');

  var insertCols = quotedCols.join(', ');
  var insertVals = quotedCols.map(function(c) { return 'S.' + c; }).join(', ');

  var sql =
    'MERGE INTO ' + target + ' AS T\n' +
    'USING (VALUES ' + valueGroups.join(',') + ') AS S (' + srcCols + ')\n' +
    'ON ' + onClause + '\n' +
    (setClause ? 'WHEN MATCHED THEN UPDATE SET ' + setClause + '\n' : '') +
    'WHEN NOT MATCHED THEN INSERT (' + insertCols + ') VALUES (' + insertVals + ')\n' +
    ';';   // MERGE must be terminated with a semicolon
  return sql;
}

// Coerce a JS value to the target column's effective type. Mirrors the
// Postgres driver; datetime is emitted as a UTC string (DATETIME2 parses ISO
// without the trailing Z). Bad values pass through so SQL Server rejects them
// and SqlQueue bisects the row into the error table.
function coerceValue(v, type) {
  if (v === undefined || v === null) return null;

  switch (type) {
    case 'string':
      if (v instanceof Date)     return dateValues.toInstantUtcClock(v);
      if (Array.isArray(v))      return JSON.stringify(v);
      if (typeof v === 'object') return JSON.stringify(v);
      return String(v);

    case 'number':
      if (typeof v === 'number') return v;
      if (typeof v === 'string') {
        var n = Number(v);
        return isNaN(n) ? v : n;   // non-numeric string → let SQL Server reject
      }
      return v;

    case 'boolean':
      if (typeof v === 'boolean') return v;
      if (typeof v === 'string') {
        var lower = v.toLowerCase().trim();
        if (lower === 'true'  || lower === '1' || lower === 'yes' || lower === 'y') return true;
        if (lower === 'false' || lower === '0' || lower === 'no'  || lower === 'n') return false;
      }
      if (typeof v === 'number')  return v !== 0;
      return v;                    // let SQL Server reject

    case 'date':
      return dateValues.toDateOnly(v);

    case 'datetime':
      return dateValues.toInstantUtcClock(v);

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


// ── A TABLE OUTSIDE THE DEFAULT SCHEMA IS LISTED AS schema.table ─────────────
//
// AdventureWorks keeps Employee in HumanResources, Product in Production. A
// list of bare names handed back "Employee", and every reader that later said
// FROM [Employee] looked in dbo: "Invalid object name 'Employee'". So when no
// schema was asked for, a table in the login's default schema keeps its bare
// name (every name saved before this still means the same table) and any other
// is "Schema.Table" — the form the query engine already splits on the dot.
// Asked for one schema, names stay bare: the caller already said which.
function listedName(schemaExpr, nameExpr) {
  return '(CASE WHEN @p0 IS NOT NULL OR ' + schemaExpr + ' = SCHEMA_NAME() THEN ' + nameExpr +
         " ELSE " + schemaExpr + " + '.' + " + nameExpr + ' END)';
}

// getTableSchema's table: "Schema.Table" as listed, or a bare name — the
// default schema's table first, else the one schema that has it (a name saved
// before schemas were listed).
var MATCH_TABLE =
  "((@p1 IS NOT NULL AND TABLE_NAME = @p0 AND TABLE_SCHEMA = @p1) OR " +
  "(@p1 IS NULL AND TABLE_SCHEMA + '.' + TABLE_NAME = @p0) OR " +
  "(@p1 IS NULL AND TABLE_NAME = @p0 AND TABLE_SCHEMA = (SELECT TOP 1 t2.TABLE_SCHEMA FROM INFORMATION_SCHEMA.TABLES t2 " +
  "WHERE t2.TABLE_NAME = @p0 ORDER BY CASE WHEN t2.TABLE_SCHEMA = SCHEMA_NAME() THEN 0 ELSE 1 END, t2.TABLE_SCHEMA)))";

async function getTableSchema(pool, tableName, schema, opts) {
  var r = await query(pool,
    'SELECT COLUMN_NAME AS name, DATA_TYPE AS dataType, CHARACTER_MAXIMUM_LENGTH AS maxLength, IS_NULLABLE AS isNullable, ' +
    'COLUMN_DEFAULT AS columnDefault, COLUMNPROPERTY(OBJECT_ID(QUOTENAME(TABLE_SCHEMA) + \'.\' + QUOTENAME(TABLE_NAME)), COLUMN_NAME, \'IsIdentity\') AS isIdentity ' +
    'FROM INFORMATION_SCHEMA.COLUMNS ' +
    'WHERE ' + MATCH_TABLE + ' ' +
    'ORDER BY ORDINAL_POSITION',
    [tableName, schema || null],
    opts
  );
  return r.rows.map(function(row) {
    // maxLength -1 is (max): nvarchar(max), varchar(max), varbinary(max).
    return { name: row.name, dataType: row.dataType, udtName: row.dataType, maxLength: row.maxLength == null ? null : Number(row.maxLength),
      nullable: row.isNullable === 'YES', hasDefault: row.columnDefault != null || Number(row.isIdentity) === 1 };
  });
}

// Table/view/procedure listing — used by the db-list-* actions. A null/omitted
// `schema` returns every schema's objects (no dbo-only default) — SQL Server
// databases commonly spread real tables across several schemas, unlike
// Postgres/MySQL where a single default schema is the normal case.
async function listTables(pool, schema, opts) {
  var r = await query(pool,
    'SELECT ' + listedName('TABLE_SCHEMA', 'TABLE_NAME') + ' AS name FROM INFORMATION_SCHEMA.TABLES ' +
    "WHERE TABLE_TYPE = 'BASE TABLE' AND (@p0 IS NULL OR TABLE_SCHEMA = @p0) " +
    'ORDER BY name',
    [schema || null],
    opts
  );
  return r.rows.map(function(row) { return row.name; });
}

// Foreign keys between this schema's tables — see foreignKeys.js.
async function listForeignKeys(pool, schema) {
  var r = await query(pool,
    'SELECT fk.name AS name, ' + listedName('SCHEMA_NAME(t.schema_id)', 't.name') + ' AS [table], ' +
    listedName('SCHEMA_NAME(rt.schema_id)', 'rt.name') + ' AS refTable, ' +
    'c.name AS [column], rc.name AS refColumn ' +
    'FROM sys.foreign_keys fk ' +
    'JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id ' +
    'JOIN sys.tables t ON t.object_id = fk.parent_object_id ' +
    'JOIN sys.tables rt ON rt.object_id = fk.referenced_object_id ' +
    'JOIN sys.columns c ON c.object_id = fkc.parent_object_id AND c.column_id = fkc.parent_column_id ' +
    'JOIN sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id ' +
    'WHERE (@p0 IS NULL OR (SCHEMA_NAME(t.schema_id) = @p0 AND SCHEMA_NAME(rt.schema_id) = @p0)) ' +
    'ORDER BY [table], fk.name, fkc.constraint_column_id',
    [schema || null]
  );
  return foreignKeys.group(r.rows);
}

// The whole database in two reads — see describe.js. Every user schema
// unless `schema`; types are the base type (a user-defined type such as
// AdventureWorks' Name reads as nvarchar); descriptions are MS_Description.
async function describeDatabase(pool, schema) {
  var cols = await query(pool,
    'SELECT s.name AS [schema], t.name AS [table], c.name AS [column], TYPE_NAME(c.system_type_id) AS dataType, ' +
    'c.is_nullable AS nullable, CAST(ept.value AS nvarchar(4000)) AS tableDescription, ' +
    'CAST(epc.value AS nvarchar(4000)) AS description, ' +
    'CASE WHEN EXISTS (SELECT 1 FROM sys.indexes i JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id ' +
    'WHERE i.object_id = t.object_id AND i.is_primary_key = 1 AND ic.column_id = c.column_id) THEN 1 ELSE 0 END AS primaryKey ' +
    'FROM sys.tables t JOIN sys.schemas s ON s.schema_id = t.schema_id ' +
    'JOIN sys.columns c ON c.object_id = t.object_id ' +
    "LEFT JOIN sys.extended_properties ept ON ept.class = 1 AND ept.major_id = t.object_id AND ept.minor_id = 0 AND ept.name = 'MS_Description' " +
    "LEFT JOIN sys.extended_properties epc ON epc.class = 1 AND epc.major_id = t.object_id AND epc.minor_id = c.column_id AND epc.name = 'MS_Description' " +
    'WHERE t.is_ms_shipped = 0 AND (@p0 IS NULL OR s.name = @p0) ' +
    'ORDER BY s.name, t.name, c.column_id',
    [schema || null]
  );
  var fks = await query(pool,
    'SELECT fk.name AS name, SCHEMA_NAME(t.schema_id) AS [schema], t.name AS [table], ' +
    'SCHEMA_NAME(rt.schema_id) AS refSchema, rt.name AS refTable, c.name AS [column], rc.name AS refColumn ' +
    'FROM sys.foreign_keys fk ' +
    'JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id ' +
    'JOIN sys.tables t ON t.object_id = fk.parent_object_id ' +
    'JOIN sys.tables rt ON rt.object_id = fk.referenced_object_id ' +
    'JOIN sys.columns c ON c.object_id = fkc.parent_object_id AND c.column_id = fkc.parent_column_id ' +
    'JOIN sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id ' +
    'WHERE (@p0 IS NULL OR SCHEMA_NAME(t.schema_id) = @p0) ' +
    'ORDER BY SCHEMA_NAME(t.schema_id), t.name, fk.name, fkc.constraint_column_id',
    [schema || null]
  );
  return describe.assemble(cols.rows, fks.rows);
}


async function listViews(pool, schema) {
  var r = await query(pool,
    'SELECT ' + listedName('TABLE_SCHEMA', 'TABLE_NAME') + ' AS name FROM INFORMATION_SCHEMA.TABLES ' +
    "WHERE TABLE_TYPE = 'VIEW' AND (@p0 IS NULL OR TABLE_SCHEMA = @p0) " +
    'ORDER BY name',
    [schema || null]
  );
  return r.rows.map(function(row) { return row.name; });
}

// ROUTINE_TYPE='PROCEDURE' only — excludes FUNCTION, same reasoning as the
// Postgres driver's listProcedures.
async function listProcedures(pool, schema) {
  var r = await query(pool,
    'SELECT ROUTINE_NAME AS name FROM INFORMATION_SCHEMA.ROUTINES ' +
    "WHERE ROUTINE_TYPE = 'PROCEDURE' AND (@p0 IS NULL OR ROUTINE_SCHEMA = @p0) " +
    'ORDER BY ROUTINE_NAME',
    [schema || null]
  );
  return r.rows.map(function(row) { return row.name; });
}

// Idempotently ensure __xeplr_movement_id__ exists (guarded single statement).
async function ensureMovementColumn(pool, tableName) {
  await query(pool,
    'IF COL_LENGTH(@p0, @p1) IS NULL\n' +
    'ALTER TABLE ' + quoteIdent(tableName) +
    ' ADD ' + quoteIdent(INTERNAL_MOVEMENT_COL) + ' NVARCHAR(255)',
    [tableName, INTERNAL_MOVEMENT_COL]
  );
}

// Idempotently ensure the UNIQUE index that backs the MERGE match.
async function ensureUpsertIndex(pool, tableName, primaryKeys) {
  if (!primaryKeys || primaryKeys.length === 0) return;
  var idxName = tableName + '_upsert_uniq';
  var cols = primaryKeys.map(quoteIdent).join(', ');
  await query(pool,
    'IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = @p0 AND object_id = OBJECT_ID(@p1))\n' +
    'CREATE UNIQUE INDEX ' + quoteIdent(idxName) +
    ' ON ' + quoteIdent(tableName) + ' (' + cols + ')',
    [idxName, tableName]
  );
}

// Stream a result set WITHOUT buffering it in memory — the read primitive
// db-fetch composes. The mssql package streams via events (`row`/`error`/
// `done`) rather than a Node Readable, so we bridge those to an async iterator
// with real backpressure: pause the request once `batchSize` rows are buffered,
// resume after the consumer drains them.
//
//   opts: { sql, params?, batchSize?, signal?, timeoutMs? }  →  async iterable<row>
async function* fetchStream(pool, opts) {
  stop.throwIfStopped(opts.signal);
  var high = Math.max(1, parseInt(opts.batchSize || 1000, 10));
  var request = pool.request();
  var params = opts.params || [];
  for (var i = 0; i < params.length; i++) request.input('p' + i, params[i]);
  request.stream = true;

  var buffer = [];
  var done = false;
  var error = null;
  var paused = false;
  var wake = null;                       // resolver for the consumer's wait

  function signal() { if (wake) { var w = wake; wake = null; w(); } }

  request.on('row', function(row) {
    buffer.push(row);
    if (buffer.length >= high && !paused) { paused = true; request.pause(); }
    signal();
  });
  request.on('error', function(err) { error = err; signal(); });
  request.on('done',  function()    { done = true;  signal(); });

  // A stop cancels the request and wakes the consumer, which may be waiting
  // for a first row the server is still working out.
  var w = stop.watch(opts.signal, opts.timeoutMs, function() {
    try { request.cancel(); } catch (_) {}
    error = error || w.why();
    signal();
  });

  // Fire the query — with stream=true this drives the events above. We don't
  // await the returned promise; the events are the source of truth.
  request.query(opts.sql).catch(function(err) { error = error || err; signal(); });

  try {
    while (true) {
      if (w.why()) throw w.why();
      if (buffer.length) {
        var batch = buffer;
        buffer = [];
        if (paused) { paused = false; request.resume(); }
        for (var j = 0; j < batch.length; j++) yield batch[j];
        continue;
      }
      if (error) throw w.why() || error;
      if (done) return;
      await new Promise(function(res) { wake = res; });
    }
  } finally {
    w.done();
    // If the consumer breaks out early, stop the underlying request.
    if (!done && !error) { try { request.cancel(); } catch (_) {} }
  }
}

async function rollbackMovement(pool, tableName, movementId) {
  var errTable = tableName + '_import_errors';
  var result = { mainDeleted: 0, errorDeleted: 0 };

  var r1 = await query(pool,
    'DELETE FROM ' + quoteIdent(tableName) +
    ' WHERE ' + quoteIdent(INTERNAL_MOVEMENT_COL) + ' = @p0',
    [movementId]
  );
  result.mainDeleted = r1.rowCount || 0;

  // Error table might not exist yet — guard with OBJECT_ID so a missing table
  // is a no-op rather than an error (parity with PG's 42P01 swallow).
  var r2 = await query(pool,
    'IF OBJECT_ID(' + quoteLiteral(errTable) + ", 'U') IS NOT NULL\n" +
    'DELETE FROM ' + quoteIdent(errTable) + ' WHERE movement_id = @p0',
    [movementId]
  );
  result.errorDeleted = r2.rowCount || 0;

  return result;
}

// STAGED REPLACE — see staging.js. SELECT … INTO copies the columns, their
// NULL-ness and the identity, but not CHECK or DEFAULT constraints: a row only
// a CHECK refuses fails the final move, which then leaves the target as it was.
var staged = require('./staging').stagingFor({
  name: 'mssql', quoteIdent: quoteIdent, quoteTable: quoteTable, query: query,
  dropTableSql: function(t) { return 'DROP TABLE IF EXISTS ' + t; },
  createStagingSql: function(t, s) { return ['SELECT TOP 0 * INTO ' + s + ' FROM ' + t]; },
  placeholder: function(n) { return '@p' + n; },
  // MERGE from one staged row per key (a key twice in the source is refused).
  upsertFromStagingSql: function(t, s, colNames, keys) {
    var set = colNames.filter(function(c) { return keys.indexOf(c) === -1; }).map(function(c) {
      return 'T.' + quoteIdent(c) + ' = S.' + quoteIdent(c);
    }).join(', ');
    var cols = colNames.map(quoteIdent);
    return 'MERGE INTO ' + t + ' AS T USING (' + require('./staging').onePerKey(s, colNames, keys, quoteIdent, '(SELECT NULL)') +
      ') AS S ON ' + keys.map(function(k) { return 'T.' + quoteIdent(k) + ' = S.' + quoteIdent(k); }).join(' AND ') +
      (set ? ' WHEN MATCHED THEN UPDATE SET ' + set : '') +
      ' WHEN NOT MATCHED THEN INSERT (' + cols.join(', ') + ') VALUES (' + cols.map(function(c) { return 'S.' + c; }).join(', ') + ');';
  },
  filesLedgerSql: function(l) {
    return "IF OBJECT_ID(N'" + l.replace(/'/g, "''") + "', N'U') IS NULL CREATE TABLE " + l +
      ' (target_table NVARCHAR(255), source_type NVARCHAR(50), file_path NVARCHAR(1024), file_size BIGINT, ' +
      'file_modified NVARCHAR(40), movement_id NVARCHAR(64), loaded_at DATETIME2)';
  },
  nowSql: 'SYSUTCDATETIME()',
  transaction: async function(pool, fn) {
    var sql = require('mssql');
    var tx = new sql.Transaction(pool);
    await tx.begin();
    try {
      var out = await fn(async function(text, params) {
        var req = new sql.Request(tx);
        (params || []).forEach(function(v, i) { req.input('p' + i, v); });
        var r = await req.query(text);
        return (r.rowsAffected || []).reduce(function(a, b) { return a + b; }, 0);
      }, async function(text, params) {
        var req = new sql.Request(tx);
        (params || []).forEach(function(v, i) { req.input('p' + i, v); });
        var r = await req.query(text);
        return r.recordset || [];
      });
      await tx.commit();
      return out;
    } catch (err) {
      await tx.rollback().catch(function() {});
      throw err;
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
  requires: ['mssql'],
  maxParams: MAX_PARAMS,

  // Connection lifecycle
  connect: connect,
  query:   query,
  close:   close,

  // SQL builders (pure functions, no DB access)
  toMssqlType:              toMssqlType,
  dataTypeToLogical:        dataTypeToLogical,
  quoteIdent:               quoteIdent,
  quoteTable:               quoteTable,
  buildCreateTableSql:      buildCreateTableSql,
  buildCreateErrorTableSql: buildCreateErrorTableSql,
  buildInsertErrorRowsSql: function(tableName, movementId, entries) {
    return errorRows.buildInsertErrorRowsSql(quoteIdent, placeholders('mssql'), tableName, movementId, entries);
  },
  buildAlterTableAddSql:    buildAlterTableAddSql,
  coerceValue:             coerceValue,
  buildInsertSql:           buildInsertSql,

  // Idempotent DDL helpers (async — guarded single-batch statements)
  ensureMovementColumn: ensureMovementColumn,
  ensureUpsertIndex:    ensureUpsertIndex,

  // Streaming read primitive (used by db-fetch)
  fetchStream: fetchStream,

  // Introspection (used by uploader.reconcile + the db-list-* actions) + rollback
  getTableSchema:   getTableSchema,
  listTables:       listTables,
  listForeignKeys: listForeignKeys,
  describeDatabase: describeDatabase,
  listViews:        listViews,
  listProcedures:   listProcedures,
  rollbackMovement: rollbackMovement,

  // Constants
  INTERNAL_ID_COL:       INTERNAL_ID_COL,
  INTERNAL_MOVEMENT_COL: INTERNAL_MOVEMENT_COL
};
