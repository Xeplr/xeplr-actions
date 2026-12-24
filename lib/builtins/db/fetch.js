// db-fetch action — routes to getDriver(input.dbType), then streams rows out
// of the source via driver.fetchStream (a server-side cursor / native stream,
// never buffering the whole result set).
//
// STREAMING BY DEFAULT. Unlike the older builtins convention (streaming_mode
// defaults false), db-fetch defaults streaming_mode=TRUE: rows are spooled to
// an NDJSON temp file and the action returns { filePath, format, bytes, rows }.
// That output plugs straight into db-push's `filePath` input for cross-engine
// replication with a bounded memory footprint at both ends.
//
// Set streaming_mode:false ONLY for known-small reads — it buffers the full
// result set into output.rows (still read via the streaming cursor internally).
//
//   modes:
//     'table'  → SELECT * FROM <table>            (input.table required)
//     'query'  → raw input.sql (+ input.params)   (input.sql required)
//   Temp file: the tenant's tmp/ under XEPLR_DATA_DIR (lib/dataDir.js),
//   named <occurrenceId>_db-fetch_<seq>.jsonl. Cleanup: none in-action — rely
//   on the sweep-temp-files action (or db-push after it consumes the file).
//
// format: 'parquet' writes a FOLDER of Parquet parts instead
// (<occurrenceId>_db-fetch_<seq>/part-00001.parquet …, then _done), typed —
// see formats/parquet.js. For a hand-off to Python or a warehouse: smaller,
// typed, and read far faster than NDJSON. mode 'table' declares the table's
// own column types; a query's are inferred from its first rows. db-push reads
// the folder back as it is.

var dbDrivers  = require('../../drivers/db');
var parquet    = require('../../formats/parquet');
var { declaredColumns } = require('./columns');
var { generateId } = require('@xeplr/utils/lib/helpers');
var path = require('path');
var fs = require('fs');
var fsp = require('fs/promises');

module.exports = {
  name: 'db-fetch',
  // For tests: the statement a step's input reads (no connection needed).
  _buildFetchSql: buildFetchSql,
  description: 'Stream rows out of a source DB table or query. Streaming by default: ' +
               'spools to an NDJSON file (output.filePath) consumable by db-push. ' +
               'Routes to the driver named by input.dbType.',
  requires: [],   // per-driver requires checked at runtime once dbType is known

  inputSchema: [
    // ── WHICH DATABASE ──────────────────────────────────────────────────
    //
    // Two routes in, and only one of them is fit for a UI.
    //
    // connectionInfoId + dbInfoId — pick a SAVED connection. The ids are all
    // that is ever stored or sent to a browser; the host swaps them for real
    // credentials server-side, immediately before this runs (see @xeplr/jobs'
    // resolveInputs). dbType comes from the connection too, because the
    // connection already knows what it is.
    //
    // connection + dbType — pass the login literally. Kept because this
    // package must work with no host at all: a script, a test, a standalone
    // worker. NOT for the job editor — a job's inputs are fetched by the
    // browser on every list load and snapshotted into every occurrence row,
    // so a password there is a password everywhere, forever.
    { name: 'connectionInfoId', type: 'string', order: 1,
      optionsFrom: 'connections',
      description: 'A saved connection. Resolved to credentials server-side.' },
    { name: 'dbInfoId',         type: 'string', order: 2,
      optionsFrom: 'databases', dependsOn: 'connectionInfoId',
      description: 'Which database on that connection.' },

    // Filled by the host from the two ids above, or supplied literally by a
    // caller with no host. `system` keeps them out of the form either way —
    // they must stay DECLARED, because @xeplr/schema-handler drops any field
    // a schema does not mention, which would strip the resolved connection on
    // its way to execute().
    { name: 'dbType',         type: 'string',  required: true, default: 'postgres', order: 3,
      system: true, options: ['postgres', 'mysql', 'mssql'],
      description: 'Taken from the connection when one is chosen.' },
    { name: 'connection',     type: 'object',  required: true, order: 4,
      system: true,
      description: 'Connection config: { host, port, user, password, database }' },
    // WHAT TO READ: a whole table, picked from the chosen database's tables
    // (optionsFrom 'tables', a list the host serves for dbInfoId), or a
    // query written by hand. A choice of two, so a fixed list — typing
    // "table" was never something to ask of anyone. showWhen asks only the
    // fields of the choice made (layout only; @xeplr/schema-handler ignores
    // it). Unset counts as 'table', the default (`orUnset`).
    // NO DEFAULT on purpose: unset, the step reads its SQL when it has some
    // and its table when it names one (buildFetchSql). A default of 'table'
    // made a step that gave only SQL fail "mode table requires input.table".
    { name: 'mode',           type: 'string',  order: 3, label: 'Read',
      options: [{ value: 'table', label: 'A whole table' }, { value: 'query', label: 'A query (SQL)' }],
      description: '"table" (SELECT * FROM input.table) or "query" (raw input.sql)' },
    { name: 'table',          type: 'string',  order: 4,
      optionsFrom: 'tables', dependsOn: 'dbInfoId',
      showWhen: { field: 'mode', equals: 'table', orUnset: true },
      description: 'Source table name (mode="table").' },
    // control 'sql': a host may offer its SQL editor for it (X-Flow's editors).
    { name: 'sql',            type: 'string',  order: 5, multiline: true, label: 'SQL', control: 'sql',
      showWhen: { field: 'mode', equals: 'query' },
      description: 'Raw SQL to stream (mode="query").' },
    { name: 'params',         type: 'array',   order: 6,
      showWhen: { field: 'mode', equals: 'query' },
      description: 'Bind params for mode="query".' },
    { name: 'streaming_mode', type: 'boolean', default: true, order: 7, group: 'Performance',
      description: 'Default TRUE → spool to a file (see format). false → inline output.rows (small reads only).' },
    { name: 'format',         type: 'string',  default: 'jsonl', order: 7, options: ['jsonl', 'parquet'], group: 'Performance',
      description: 'The spooled file: jsonl (one JSON row per line) or parquet (a folder of typed Parquet parts, for Python or a warehouse).' },
    { name: 'partRows',       type: 'number',  default: parquet.PART_ROWS, order: 8, group: 'Performance',
      description: 'parquet only: rows per part file.' },
    { name: 'batchSize',      type: 'number',  default: 1000, order: 8, group: 'Performance',
      description: 'Rows pulled per cursor round-trip / stream highWaterMark.' }
  ],

  // THE FIRST ROWS, through the same statement and cursor a run uses, then
  // stop: nothing is spooled. The output is what a run hands on, with the
  // file it would write named but not written.
  preview: async function(ctx) {
    var input = ctx.input || {};
    var driver = dbDrivers.getDriver(input.dbType);
    dbDrivers.checkDriverRequires('db-fetch', input.dbType, driver);
    var built = buildFetchSql(driver, input);
    var pool = await driver.connect(input.connection);
    var rows = [];
    try {
      // Stopped when the person who asked for it stops waiting (the host's signal).
      var stream = driver.fetchStream(pool, { sql: built.sql, params: built.params, batchSize: require('../../runner').PREVIEW_ROWS, signal: (ctx.system || {}).signal });
      for await (var row of stream) {
        rows.push(row);
        if (rows.length >= require('../../runner').PREVIEW_ROWS) break;
      }
    } finally {
      await driver.close(pool);
    }
    var output = input.streaming_mode === false
      ? { rows: rows, rowCount: rows.length, streaming: false }
      : { filePath: '(a file in this company\'s tmp/, written when it runs)', format: formatOf(input), bytes: 0, rows: rows.length, streaming: true };
    return { output: output, rows: rows };
  },

  execute: async function(ctx) {
    var input = ctx.input || {};
    var system = ctx.system || {};

    var driver = dbDrivers.getDriver(input.dbType);
    dbDrivers.checkDriverRequires('db-fetch', input.dbType, driver);
    if (typeof driver.fetchStream !== 'function') {
      throw new Error('db-fetch: driver "' + input.dbType + '" does not implement fetchStream yet');
    }

    var built = buildFetchSql(driver, input);
    var streaming = input.streaming_mode !== false;   // default TRUE
    var pool = await driver.connect(input.connection);

    try {
      // A stopped run stops its query IN THE DATABASE (the driver cancels it).
      var rowStream = driver.fetchStream(pool, {
        sql: built.sql, params: built.params, batchSize: input.batchSize || 1000, signal: system.signal
      });

      if (!streaming) {
        var rows = [];
        for await (var row of rowStream) rows.push(row);
        return { rows: rows, rowCount: rows.length, streaming: false };
      }

      if (formatOf(input) === 'parquet') {
        var columns = await declaredColumns(driver, pool, input);
        var folder = await resolveOutputPath(system, '');
        var written;
        try {
          written = await parquet.writeAll(rowStream, {
            dir: folder, columns: columns, partRows: input.partRows, signal: system.signal
          });
        } catch (err) {
          fs.rmSync(folder, { recursive: true, force: true });
          throw err;
        }
        return {
          filePath:  written.path,
          format:    'parquet',
          parts:     written.parts.length,
          bytes:     written.bytes,
          rows:      written.rows,
          streaming: true
        };
      }

      var filePath = await resolveOutputPath(system, '.jsonl');
      var stats = await writeNDJSON(filePath, rowStream);
      return {
        filePath:  filePath,
        format:    'jsonl',
        bytes:     stats.bytes,
        rows:      stats.rows,
        streaming: true
      };
    } finally {
      await driver.close(pool);
    }
  }
};

// ─── helpers ────────────────────────────────────────────────────────────

function buildFetchSql(driver, input) {
  var mode = input.mode || (input.table || !input.sql ? 'table' : 'query');
  if (mode === 'table') {
    if (!input.table) throw new Error('db-fetch: mode "table" requires input.table');
    return { sql: 'SELECT * FROM ' + (driver.quoteTable || driver.quoteIdent)(input.table), params: [] };
  }
  if (mode === 'query') {
    if (!input.sql) throw new Error('db-fetch: mode "query" requires input.sql');
    return { sql: input.sql, params: input.params || [] };
  }
  throw new Error('db-fetch: unsupported mode "' + mode + '" (use "table" or "query")');
}


function formatOf(input) {
  var f = String(input.format || 'jsonl').toLowerCase();
  if (f !== 'jsonl' && f !== 'parquet') throw new Error('db-fetch: format must be "jsonl" or "parquet" — got "' + input.format + '"');
  return f;
}

// The tenant's own temporary folder (lib/dataDir.js). No extension: a folder.
async function resolveOutputPath(system, extension) {
  var dir = require('../../dataDir').scratch();
  var base = (system.occurrenceId || generateId()) + '_db-fetch_' + generateId() + extension;
  return path.join(dir, base);
}
// Write an async iterable of rows to an NDJSON file, honoring write
// backpressure (await 'drain' when the OS buffer is full). One JSON object
// per line — the exact shape db-push's filePath reader expects.
async function writeNDJSON(filePath, rowIterable) {
  var ws = fs.createWriteStream(filePath, { encoding: 'utf8' });
  var rows = 0;
  var bytes = 0;
  try {
    for await (var row of rowIterable) {
      var line = JSON.stringify(row) + '\n';
      bytes += Buffer.byteLength(line);
      rows++;
      if (!ws.write(line)) {
        await new Promise(function(resolve, reject) {
          ws.once('drain', resolve);
          ws.once('error', reject);
        });
      }
    }
  } finally {
    await new Promise(function(resolve, reject) {
      ws.end(resolve);
      ws.once('error', reject);
    });
  }
  return { rows: rows, bytes: bytes };
}
