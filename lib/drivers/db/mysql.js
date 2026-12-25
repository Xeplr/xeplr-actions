// MySQL / MariaDB driver — parity with db/postgres.js. SqlQueue owns retries
// + bisection + abort, so the driver just does connect / query / close and
// provides the SQL builders the uploader composes into batch INSERTs.
//
// Peer dep: mysql2 (declared optional in @xeplr/actions/package.json).
//
// Dialect differences from Postgres worth calling out:
//   • Placeholders are positional `?` (not `$1`).
//   • Identifiers are backtick-quoted (not double-quoted).
//   • MySQL 8 has NO `ADD COLUMN IF NOT EXISTS` and NO `CREATE INDEX IF NOT
//     EXISTS`, so ensureMovementColumn / ensureUpsertIndex introspect
//     information_schema first, then run the DDL only if absent.
//   • mysql2's pool.query resolves to `[rows]` — query() normalizes it to the
//     Postgres-shaped `{ rows, rowCount }` so the rest of the framework is
//     dialect-agnostic.
//
// Type mapping — deliberately narrow, mirroring the Postgres driver's intent:
//   string  → LONGTEXT
//   number  → DECIMAL(38,10)   (exact; > 10 fractional digits are rounded —
//                               pre-create a wider column if you need more)
//   boolean → TINYINT(1)
//   date          → DATE         (the same day — dateValues.js)
//   datetime      → DATETIME(6)  (an instant, written in UTC)
//   localdatetime → DATETIME(6)  (no zone; its digits as they were)
//   object  → JSON
//   array   → JSON

var TYPE_MAP = {
  string:   'LONGTEXT',
  number:   'DECIMAL(38,10)',
  boolean:  'TINYINT(1)',
  date:     'DATE',
  datetime: 'DATETIME(6)',      // an instant, written in UTC
  localdatetime: 'DATETIME(6)', // a wall-clock reading, written as its digits
  object:   'JSON',
  array:    'JSON'
};

// information_schema DATA_TYPE (lowercase) → our logical types, for reconcile.
var NATIVE_TO_LOGICAL = {
  varchar: 'string', char: 'string', text: 'string', tinytext: 'string',
  mediumtext: 'string', longtext: 'string', enum: 'string', set: 'string',
  int: 'number', integer: 'number', bigint: 'number', smallint: 'number',
  mediumint: 'number', tinyint: 'number', decimal: 'number', numeric: 'number',
  float: 'number', double: 'number', bit: 'boolean',
  // 'date' maps to its OWN logical type — see reconcile.js. A DATE column
  // created as DATETIME acquires a midnight that shifts under a timezone.
  // DATETIME has no zone — its digits are copied as they are (dateValues.js).
  // TIMESTAMP is an instant, read in UTC (the session is pinned to it below).
  date: 'date', datetime: 'localdatetime', timestamp: 'datetime',
  time: 'datetime', year: 'datetime',
  json: 'object'
};


// Dates and times: one shared rule for every driver (dateValues.js).
var dateValues = require('./dateValues');
var foreignKeys = require('./foreignKeys');
var describe = require('./describe');

var INTERNAL_ID_COL       = '__xeplr_id__';
var INTERNAL_MOVEMENT_COL = '__xeplr_movement_id__';

// MySQL's max placeholders per prepared statement is 65,535 — same ceiling as
// PG. Stay comfortably under it; the uploader divides by params-per-row.
var MAX_PARAMS = 60000;

async function connect(config) {
  var mysql = require('mysql2/promise');
  // timezone:'Z' makes mysql2 read/write DATETIME as UTC, matching how
  // coerceValue serializes datetimes. dateStrings avoids local-tz Date shifts.
  var pool = mysql.createPool({
    host:              config.host || 'localhost',
    port:              config.port || 3306,
    user:              config.user,
    password:          config.password,
    database:          config.database,
    connectionLimit:   config.maxConnections || 10,
    timezone:          'Z',
    dateStrings:       true,
    supportBigNumbers: true,
    bigNumberStrings:  true,
    // A VALUE IS A VALUE. Without this mysql2 expands an object bound to `?`
    // into `key` = value pairs and nested arrays into lists — so a filter value
    // of {"a":1} rewrites the predicate instead of being compared to it.
    stringifyObjects:  true
    // multipleStatements stays at its default (off): one statement per query.
  });
  // THE SESSION IS IN UTC. MySQL hands a TIMESTAMP back in the session's zone
  // (the server's own unless told), so without this the same instant read
  // from a server set to India time came back 5½ hours off. Run first on
  // every connection the pool opens; mysql2 queues it ahead of any query.
  pool.pool.on('connection', function(conn) {
    conn.query("SET time_zone = '+00:00'");
  });
  // READ-ONLY CONNECTIONS — `connect({ ..., readOnly: true })` for SQL the
  // caller did not write itself. Every connection the pool opens is put into
  // read-only transaction mode before it is used, so a write fails.
  if (config.readOnly) {
    pool.pool.on('connection', function(conn) {
      conn.query('SET SESSION TRANSACTION READ ONLY');
    });
  }
  return pool;
}

async function close(pool) {
  if (pool) await pool.end();
}

// ── STOPPING A QUERY (stop.js) ─────────────────────────────────────────────
// A stop is KILL QUERY <the connection's thread id>, sent on a connection of
// its own: the pool's may all be busy with the very queries being stopped.
// The time limit is a timer here that kills the same way — MySQL's own
// max_execution_time covers SELECTs only, and MariaDB spells it differently.
var stop = require('./stop');

/** Kill whatever thread `threadId` is running, from a connection of its own. */
async function killQuery(pool, threadId) {
  var mysql = require('mysql2/promise');
  var c = pool.pool.config.connectionConfig;
  var conn = await mysql.createConnection({ host: c.host, port: c.port, user: c.user, password: c.password, connectTimeout: 5000 });
  try {
    await conn.query('KILL QUERY ' + Number(threadId));
  } finally {
    await conn.end().catch(function() {});
  }
}

/** Watch one checked-out connection's query; `killed` is the pending kill. */
function watchConn(pool, conn, opts) {
  var state = { killed: null };
  state.w = stop.watch(opts.signal, opts.timeoutMs, function() {
    state.killed = killQuery(pool, conn.connection.threadId).catch(function() { /* it finished first, or the server is gone */ });
  });
  return state;
}

/** Give the connection back — destroyed when a query on it was stopped. */
async function giveBack(state, conn) {
  state.w.done();
  if (state.killed) await state.killed;
  if (state.w.why()) conn.destroy();
  else conn.release();
}

// Normalize mysql2's `[rows|ResultSetHeader, fields]` to Postgres shape.
//
// The second element is the field list, which mysql2 returns even for a
// SELECT that matched nothing — so `columns` describes the result's shape
// when there is not a single row to infer it from.
async function query(pool, sql, params, opts) {
  opts = opts || {};
  stop.throwIfStopped(opts.signal);
  var res;
  if (opts.signal || stop.limitOf(opts.timeoutMs)) {
    var conn = await pool.getConnection();
    var state = watchConn(pool, conn, opts);
    try {
      res = await conn.query(sql, params || []);
      // A killed statement can still come back normally (SLEEP() answers 1
      // when killed): stopped is stopped, whatever it returned.
      if (state.w.why()) throw state.w.why();
    } catch (err) {
      throw state.w.why() || err;
    } finally {
      await giveBack(state, conn);
    }
  } else {
    res = await pool.query(sql, params || []);
  }
  var out = res[0];
  var fields = res[1];

  // A CALL ANSWERS WITH MULTIPLE RESULT SETS, and that is not an edge case —
  // it is what every stored procedure that SELECTs does. mysql2 returns
  // `[ [rows], OkPacket ]` for one, so `out` is an array whose first element
  // is itself an array, and `fields` is `[ [fields], undefined ]`.
  //
  // Read as a plain SELECT that produced: rows = [ [ {...} ], OkPacket ] — a
  // result set wrapped in another one — and columns mapped `f.name` over that
  // undefined second entry, which threw "Cannot read properties of undefined
  // (reading 'name')". So a procedure returning rows failed on MySQL with an
  // error naming nothing to do with procedures. Nothing hit it before because
  // nothing could call one: db-move's procedure mode is only exercised against
  // mssql/postgres in practice, and there was no other caller.
  //
  // THE FIRST result set is the answer. A procedure that SELECTs twice is
  // telling the caller two things and this action's shape has room for one;
  // taking the first is the same rule every client library applies, rather
  // than concatenating rows of different widths into one nonsense list.
  if (Array.isArray(out) && out.length && Array.isArray(out[0])) {
    var rows = out[0];
    var firstFields = (Array.isArray(fields) && fields[0]) || [];
    return {
      rows: rows,
      rowCount: rows.length,
      columns: firstFields.map(function(f) { return f.name; })
    };
  }

  var columns = (fields || []).map(function(f) { return f.name; });
  if (Array.isArray(out)) {
    return { rows: out, rowCount: out.length, columns: columns };   // SELECT
  }
  // DML, and a CALL whose procedure returns nothing at all — both answer with
  // an OkPacket rather than a result set.
  return { rows: [], rowCount: (out && out.affectedRows) || 0, columns: [] };
}

function toMysqlType(type) { return TYPE_MAP[type] || 'LONGTEXT'; }

function dataTypeToLogical(dataType) {
  return NATIVE_TO_LOGICAL[String(dataType).toLowerCase()] || 'string';
}

// Backtick-quote a MySQL identifier, escaping embedded backticks.
function quoteIdent(name) {
  return '`' + String(name).replace(/`/g, '``') + '`';
}

function buildCreateTableSql(tableName, columns, primaryKeys) {
  var defs = [];
  defs.push(quoteIdent(INTERNAL_ID_COL)       + ' BIGINT AUTO_INCREMENT PRIMARY KEY');
  defs.push(quoteIdent(INTERNAL_MOVEMENT_COL) + ' VARCHAR(255) NOT NULL');
  for (var i = 0; i < columns.length; i++) {
    defs.push(quoteIdent(columns[i].name) + ' ' + columnDef(columns[i], primaryKeys));
  }
  return 'CREATE TABLE IF NOT EXISTS ' + quoteIdent(tableName) +
         ' (\n  ' + defs.join(',\n  ') + '\n)';
}

// A string PK column can't be LONGTEXT — MySQL rejects TEXT/BLOB in an index
// key without a prefix length. UPSERT needs a UNIQUE index on the PK cols, so
// bound PK string columns to VARCHAR(255) (indexable; 255 utf8mb4 chars keeps
// composite keys under InnoDB's 3072-byte prefix limit). Pre-create the table
// with a wider bounded VARCHAR if your keys are longer.
function columnDef(col, primaryKeys) {
  if (col.type === 'string' && primaryKeys && primaryKeys.indexOf(col.name) !== -1) {
    return 'VARCHAR(255)';
  }
  return toMysqlType(col.type);
}

function buildCreateErrorTableSql(tableName) {
  var errTable = tableName + '_import_errors';
  return 'CREATE TABLE IF NOT EXISTS ' + quoteIdent(errTable) + ' (\n' +
    '  ' + quoteIdent(INTERNAL_ID_COL) + ' BIGINT AUTO_INCREMENT PRIMARY KEY,\n' +
    '  movement_id VARCHAR(255) NOT NULL,\n' +
    '  row_num INT,\n' +
    '  error_description LONGTEXT,\n' +
    '  underlying_sql LONGTEXT,\n' +
    '  raw_row JSON,\n' +
    '  recorded_at DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6)\n' +
    ')';
}

// One plain `ALTER TABLE ADD COLUMN` per column. NOT idempotent (MySQL 8 has
// no IF NOT EXISTS for ADD COLUMN) — for idempotent movement-column handling
// use ensureMovementColumn().
function buildAlterTableAddSql(tableName, columns) {
  return columns.map(function(c) {
    return 'ALTER TABLE ' + quoteIdent(tableName) +
           ' ADD COLUMN ' + quoteIdent(c.name) + ' ' + toMysqlType(c.type);
  });
}

// Bulk INSERT (UPSERT via ON DUPLICATE KEY UPDATE when primaryKeys given).
// Parameterized with `?`; values never concatenated into SQL.
function buildInsertSql(tableName, rows, columns, movementId, primaryKeys) {
  var colNames = columns.map(function(c) { return c.name; });
  var allCols  = [INTERNAL_MOVEMENT_COL].concat(colNames);

  var params = [];
  var groups = [];

  for (var r = 0; r < rows.length; r++) {
    var row = rows[r];
    var placeholders = ['?'];
    params.push(movementId);
    for (var c = 0; c < colNames.length; c++) {
      placeholders.push('?');
      params.push(coerceValue(row[colNames[c]], columns[c].type));
    }
    groups.push('(' + placeholders.join(',') + ')');
  }

  var sql = 'INSERT INTO ' + quoteIdent(tableName) +
            ' (' + allCols.map(quoteIdent).join(', ') + ') VALUES ' + groups.join(',');

  if (primaryKeys && primaryKeys.length > 0) {
    // Non-PK user columns update on conflict. __xeplr_movement_id__ ALWAYS
    // updates so the latest movement "owns" the row and rollback finds it.
    // VALUES() is deprecated in MySQL 8.0.20+ but has the widest version
    // support across MySQL 5.7 / 8 / MariaDB — keep it for portability.
    var updateCols = colNames.filter(function(c) { return primaryKeys.indexOf(c) === -1; });
    var setColumns = updateCols.concat([INTERNAL_MOVEMENT_COL]);
    var setClause = setColumns.map(function(c) {
      return quoteIdent(c) + ' = VALUES(' + quoteIdent(c) + ')';
    }).join(', ');
    sql += ' ON DUPLICATE KEY UPDATE ' + setClause;
  }

  return { sql: sql, params: params };
}

// Coerce a JS value to the target column's effective type. Mirrors the
// Postgres driver; the only dialect divergence is datetime (UTC string) and
// boolean (0|1). Bad values pass through so MySQL rejects them and SqlQueue
// bisects the row into the error table.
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
        return isNaN(n) ? v : n;   // non-numeric string → let MySQL reject
      }
      return v;

    case 'boolean':
      if (typeof v === 'boolean') return v ? 1 : 0;
      if (typeof v === 'string') {
        var lower = v.toLowerCase().trim();
        if (lower === 'true'  || lower === '1' || lower === 'yes' || lower === 'y') return 1;
        if (lower === 'false' || lower === '0' || lower === 'no'  || lower === 'n') return 0;
      }
      if (typeof v === 'number')  return v !== 0 ? 1 : 0;
      return v;                    // let MySQL reject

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


async function getTableSchema(pool, tableName, schema, opts) {
  var r = await query(pool,
    'SELECT COLUMN_NAME AS name, DATA_TYPE AS dataType, COLUMN_TYPE AS udtName, CHARACTER_MAXIMUM_LENGTH AS maxLength, ' +
    'IS_NULLABLE AS isNullable, COLUMN_DEFAULT AS columnDefault, EXTRA AS extra ' +
    'FROM information_schema.COLUMNS ' +
    'WHERE TABLE_SCHEMA = COALESCE(?, DATABASE()) AND TABLE_NAME = ? ' +
    'ORDER BY ORDINAL_POSITION',
    [schema || null, tableName],
    opts
  );
  return r.rows.map(function(row) {
    return { name: row.name, dataType: row.dataType, udtName: row.udtName, maxLength: row.maxLength == null ? null : Number(row.maxLength),
      nullable: row.isNullable === 'YES', hasDefault: row.columnDefault != null || /auto_increment|DEFAULT_GENERATED/i.test(row.extra || '') };
  });
}

// Table/view/procedure listing — used by the db-list-* actions. MySQL has no
// separate schema concept from the database itself, so a null/omitted
// `schema` falls back to DATABASE() (the connection's own db), same as
// getTableSchema above.
async function listTables(pool, schema, opts) {
  var r = await query(pool,
    "SELECT TABLE_NAME AS name FROM information_schema.TABLES " +
    "WHERE TABLE_SCHEMA = COALESCE(?, DATABASE()) AND TABLE_TYPE = 'BASE TABLE' " +
    "ORDER BY TABLE_NAME",
    [schema || null],
    opts
  );
  return r.rows.map(function(row) { return row.name; });
}

// Foreign keys between this schema's tables — see foreignKeys.js.
async function listForeignKeys(pool, schema) {
  var r = await query(pool,
    'SELECT CONSTRAINT_NAME AS name, TABLE_NAME AS `table`, REFERENCED_TABLE_NAME AS refTable, ' +
    'COLUMN_NAME AS `column`, REFERENCED_COLUMN_NAME AS refColumn ' +
    'FROM information_schema.KEY_COLUMN_USAGE ' +
    'WHERE TABLE_SCHEMA = COALESCE(?, DATABASE()) AND REFERENCED_TABLE_NAME IS NOT NULL ' +
    'AND REFERENCED_TABLE_SCHEMA = TABLE_SCHEMA ' +
    'ORDER BY TABLE_NAME, CONSTRAINT_NAME, ORDINAL_POSITION',
    [schema || null]
  );
  return foreignKeys.group(r.rows);
}

// The whole database in two reads — see describe.js. The connection's
// database unless `schema`; descriptions are COMMENT.
async function describeDatabase(pool, schema) {
  var cols = await query(pool,
    'SELECT c.TABLE_SCHEMA AS `schema`, c.TABLE_NAME AS `table`, c.COLUMN_NAME AS `column`, c.DATA_TYPE AS dataType, ' +
    "c.IS_NULLABLE AS nullable, c.COLUMN_KEY = 'PRI' AS primaryKey, c.COLUMN_COMMENT AS description, " +
    't.TABLE_COMMENT AS tableDescription ' +
    'FROM information_schema.COLUMNS c ' +
    'JOIN information_schema.TABLES t ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME ' +
    "WHERE c.TABLE_SCHEMA = COALESCE(?, DATABASE()) AND t.TABLE_TYPE = 'BASE TABLE' " +
    'ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION',
    [schema || null]
  );
  var fks = await query(pool,
    'SELECT CONSTRAINT_NAME AS name, TABLE_SCHEMA AS `schema`, TABLE_NAME AS `table`, ' +
    'REFERENCED_TABLE_SCHEMA AS refSchema, REFERENCED_TABLE_NAME AS refTable, ' +
    'COLUMN_NAME AS `column`, REFERENCED_COLUMN_NAME AS refColumn ' +
    'FROM information_schema.KEY_COLUMN_USAGE ' +
    'WHERE TABLE_SCHEMA = COALESCE(?, DATABASE()) AND REFERENCED_TABLE_NAME IS NOT NULL ' +
    'ORDER BY TABLE_NAME, CONSTRAINT_NAME, ORDINAL_POSITION',
    [schema || null]
  );
  return describe.assemble(cols.rows, fks.rows);
}


async function listViews(pool, schema) {
  var r = await query(pool,
    "SELECT TABLE_NAME AS name FROM information_schema.TABLES " +
    "WHERE TABLE_SCHEMA = COALESCE(?, DATABASE()) AND TABLE_TYPE = 'VIEW' " +
    "ORDER BY TABLE_NAME",
    [schema || null]
  );
  return r.rows.map(function(row) { return row.name; });
}

// ROUTINE_TYPE='PROCEDURE' only — excludes FUNCTION, same reasoning as the
// Postgres driver's listProcedures.
async function listProcedures(pool, schema) {
  var r = await query(pool,
    "SELECT ROUTINE_NAME AS name FROM information_schema.ROUTINES " +
    "WHERE ROUTINE_SCHEMA = COALESCE(?, DATABASE()) AND ROUTINE_TYPE = 'PROCEDURE' " +
    "ORDER BY ROUTINE_NAME",
    [schema || null]
  );
  return r.rows.map(function(row) { return row.name; });
}

// Idempotently ensure __xeplr_movement_id__ exists (introspect, then ALTER).
async function ensureMovementColumn(pool, tableName) {
  var exists = await query(pool,
    'SELECT 1 FROM information_schema.COLUMNS ' +
    'WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? LIMIT 1',
    [tableName, INTERNAL_MOVEMENT_COL]
  );
  if (exists.rows.length) return;
  await query(pool,
    'ALTER TABLE ' + quoteIdent(tableName) +
    ' ADD COLUMN ' + quoteIdent(INTERNAL_MOVEMENT_COL) + ' VARCHAR(255)'
  );
}

// LOB types that MySQL refuses to index without an explicit prefix length.
var LOB_TYPES = {
  tinytext: 1, text: 1, mediumtext: 1, longtext: 1,
  tinyblob: 1, blob: 1, mediumblob: 1, longblob: 1
};

// Idempotently ensure the UNIQUE index that backs ON DUPLICATE KEY UPDATE.
// Introspects the PK columns' actual types so it works even against a
// pre-existing table whose key column is TEXT/BLOB (indexes a 255-char prefix
// in that case — MySQL won't index a LOB column without one).
async function ensureUpsertIndex(pool, tableName, primaryKeys) {
  if (!primaryKeys || primaryKeys.length === 0) return;
  var idxName = upsertIndexName(tableName);
  var exists = await query(pool,
    'SELECT 1 FROM information_schema.STATISTICS ' +
    'WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ? LIMIT 1',
    [tableName, idxName]
  );
  if (exists.rows.length) return;

  var schema = await getTableSchema(pool, tableName);
  var typeByName = {};
  schema.forEach(function(c) { typeByName[c.name] = String(c.dataType).toLowerCase(); });

  var cols = primaryKeys.map(function(pk) {
    return quoteIdent(pk) + (LOB_TYPES[typeByName[pk]] ? '(255)' : '');
  }).join(', ');

  await query(pool,
    'CREATE UNIQUE INDEX ' + quoteIdent(idxName) +
    ' ON ' + quoteIdent(tableName) + ' (' + cols + ')'
  );
}

// MySQL index names cap at 64 chars — truncate the table portion if needed.
function upsertIndexName(tableName) {
  var suffix = '_upsert_uniq';
  var room = 64 - suffix.length;
  var base = tableName.length > room ? tableName.slice(0, room) : tableName;
  return base + suffix;
}

// Stream a result set WITHOUT buffering it in memory — the read primitive
// db-fetch composes. mysql2 exposes a native row stream on the core connection;
// `for await` over it applies backpressure (highWaterMark bounds the rows
// buffered in the driver before it pauses reading from the socket).
//
//   opts: { sql, params?, batchSize?, signal?, timeoutMs? }  →  async iterable<row>
async function* fetchStream(pool, opts) {
  stop.throwIfStopped(opts.signal);
  var batchSize = Math.max(1, parseInt(opts.batchSize || 1000, 10));
  var conn = await pool.getConnection();
  var state = watchConn(pool, conn, opts);
  try {
    // .stream() lives on the core (non-promise) connection under .connection.
    var core = conn.connection;
    var q = (opts.params && opts.params.length)
      ? { sql: opts.sql, values: opts.params }
      : opts.sql;
    var stream = core.query(q).stream({ highWaterMark: batchSize });
    for await (var row of stream) {
      if (state.w.why()) throw state.w.why();
      yield row;
    }
    if (state.w.why()) throw state.w.why();
  } catch (err) {
    throw state.w.why() || err;
  } finally {
    await giveBack(state, conn);
  }
}

async function rollbackMovement(pool, tableName, movementId) {
  var errTable = tableName + '_import_errors';
  var result = { mainDeleted: 0, errorDeleted: 0 };

  var r1 = await query(pool,
    'DELETE FROM ' + quoteIdent(tableName) +
    ' WHERE ' + quoteIdent(INTERNAL_MOVEMENT_COL) + ' = ?',
    [movementId]
  );
  result.mainDeleted = r1.rowCount || 0;

  try {
    var r2 = await query(pool,
      'DELETE FROM ' + quoteIdent(errTable) + ' WHERE movement_id = ?',
      [movementId]
    );
    result.errorDeleted = r2.rowCount || 0;
  } catch (err) {
    if (err.code !== 'ER_NO_SUCH_TABLE') throw err;   // table absent → ignore
  }

  return result;
}

// STAGED REPLACE — see staging.js. CREATE TABLE … LIKE copies the columns,
// NOT NULL, defaults, indexes and (8.0.16+) CHECK constraints.
var staged = require('./staging').stagingFor({
  name: 'mysql', quoteIdent: quoteIdent, query: query,
  dropTableSql: function(t) { return 'DROP TABLE IF EXISTS ' + t; },
  createStagingSql: function(t, s) { return ['CREATE TABLE ' + s + ' LIKE ' + t]; },
  placeholder: function() { return '?'; },
  // LIKE copied the upsert's unique index; on the staging table it would
  // refuse a key staged twice instead of letting the later one count.
  afterCreateStaging: async function(pool, tableName, staging) {
    var idx = upsertIndexName(tableName);
    var found = await query(pool, 'SHOW INDEX FROM ' + quoteIdent(staging) + ' WHERE Key_name = ?', [idx]);
    if (found.rows && found.rows.length) await query(pool, 'DROP INDEX ' + quoteIdent(idx) + ' ON ' + quoteIdent(staging));
  },
  // ON DUPLICATE KEY on the upsert's unique index; one staged row per key.
  // A derived table, so its ON cannot be read as a join's.
  upsertFromStagingSql: function(t, s, colNames, keys) {
    var cols = colNames.map(quoteIdent).join(', ');
    var set = colNames.filter(function(c) { return keys.indexOf(c) === -1; }).map(function(c) {
      return quoteIdent(c) + ' = VALUES(' + quoteIdent(c) + ')';
    }).join(', ');
    return 'INSERT INTO ' + t + ' (' + cols + ') SELECT * FROM (' +
      require('./staging').onePerKey(s, colNames, keys, quoteIdent, '(SELECT NULL)') + ') AS __xeplr_src' +
      ' ON DUPLICATE KEY UPDATE ' + set;
  },
  filesLedgerSql: function(l) {
    return 'CREATE TABLE IF NOT EXISTS ' + l + ' (target_table VARCHAR(255), source_type VARCHAR(50), file_path VARCHAR(1024), ' +
      'file_size BIGINT, file_modified VARCHAR(40), movement_id VARCHAR(64), loaded_at DATETIME)';
  },
  nowSql: 'UTC_TIMESTAMP()',
  transaction: async function(pool, fn) {
    var conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      var out = await fn(async function(sql, params) { var r = await conn.query(sql, params || []); return (r[0] && r[0].affectedRows) || 0; },
        async function(sql, params) { var r = await conn.query(sql, params || []); return Array.isArray(r[0]) ? r[0] : []; });
      await conn.commit();
      return out;
    } catch (err) {
      await conn.rollback().catch(function() {});
      throw err;
    } finally {
      conn.release();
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
  requires: ['mysql2'],
  maxParams: MAX_PARAMS,

  // Connection lifecycle
  connect: connect,
  query:   query,
  close:   close,

  // SQL builders (pure functions, no DB access)
  toMysqlType:              toMysqlType,
  dataTypeToLogical:        dataTypeToLogical,
  quoteIdent:               quoteIdent,
  buildCreateTableSql:      buildCreateTableSql,
  buildCreateErrorTableSql: buildCreateErrorTableSql,
  buildInsertErrorRowsSql: function(tableName, movementId, entries) {
    return errorRows.buildInsertErrorRowsSql(quoteIdent, placeholders('mysql'), tableName, movementId, entries);
  },
  buildAlterTableAddSql:    buildAlterTableAddSql,
  coerceValue:             coerceValue,
  buildInsertSql:           buildInsertSql,

  // Idempotent DDL helpers (async — MySQL lacks single-statement guards)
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
