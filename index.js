var registry  = require('./lib/registry');
var runner    = require('./lib/runner');
var errors    = require('./lib/errors');
var builtins  = require('./lib/builtins');
var uploader  = require('./lib/uploader');
var streaming = require('./lib/streaming');
var dbDrivers = require('./lib/drivers/db');
var fileDrivers = require('./lib/drivers/file');
var formats   = require('./lib/formats');
var configDb  = require('./lib/uploader/attach');

module.exports = {
  // Registry
  register:      registry.register,
  get:           registry.get,
  has:           registry.has,
  list:          registry.list,
  clear:         registry.clear,

  // Safe invocation — two forms:
  //   runAction({ name, input, system?, timeoutMs? })
  //   runAction(nameOrAction, input, opts?)
  runAction:     runner.runAction,
  // What a step would hand on, read without a side effect (an action's
  // `preview`), or its declared example. Never runs `execute`.
  previewAction: runner.previewAction,
  PREVIEW_ROWS:  runner.PREVIEW_ROWS,

  // Saved connections: an id in the definition, the login only in the call.
  // Shared by @xeplr/jobs and @xeplr/workflow-engine. See lib/connections.js.
  resolveConnections: require('./lib/connections').resolveConnections,
  connectionFieldFor: require('./lib/connections').connectionFieldFor,

  // Senders for the notify step — functions registered as plugins:
  //   registerSender({ name, label, kinds, inputSchema?, send })
  //   senders() → [{ name, label, kinds, inputSchema }] (a line's "Send with")
  registerSender: require('./lib/notify').registerSender,
  senders:        require('./lib/notify').senders,
  //   callActions() → [{ name, label, description }]: actions registered with
  //   event 'call' (whole call in, they decide) — a "Run an action" line's dropdown
  callActions:    require('./lib/notify').callActions,

  // Errors
  ActionNotRegisteredError:     errors.ActionNotRegisteredError,
  ActionMissingDependencyError: errors.ActionMissingDependencyError,
  TransientError:               errors.TransientError,

  // Built-in actions
  //   var { register, builtins } = require('@xeplr/actions');
  //   register(builtins.sendEmail);                    ← simple
  //   register(builtins.fileUpload({ metaKnex }));     ← factory-shaped when config is needed
  builtins:      builtins,

  // Source kinds for the move action: kinds(), readerFor(kind) (its inputs
  // and read), sample(kind, input, system, n). See lib/move/readers.js.
  sources:       require('./lib/move/readers'),

  // Signed S3 links — a browser sends a file straight to a bucket, the server
  // only signs: start / links / finish / cancel, uploadLink, downloadLink,
  // plan, keyFor. See lib/s3/presign.js and README "Signed S3 links".
  s3:            require('./lib/s3/presign'),

  // Primitives (used internally by actions and exposed for consumers writing
  // their own — e.g. a UI wizard showing inferred columns from a CSV sample
  // before actually committing to an import).
  uploader:      uploader,
  // The uploader's own tables (_import_errors, __xeplr_staging, __xeplr_loads), to leave out of table pickers.
  isInternalTable: require('./lib/drivers/db/internalTables').isInternalTable,
  isInternalColumn: require('./lib/drivers/db/internalTables').isInternalColumn,
  inferColumns:  uploader.inferColumns,
  streaming:     streaming,
  drivers:       { db: dbDrivers, file: fileDrivers },
  formats:       formats,
  // { getWriter(type), INFO, SUPPORTED } — csv / xlsx / pdf / parquet writers behind export-table.
  writers:       require('./lib/formats/writers'),
  // { open, writeAll, readRows, columnsOf, isParquet } — rows to a folder of
  // Parquet parts and back, through DuckDB (lib/formats/parquet.js).
  parquet:       require('./lib/formats/parquet'),

  // xeplr_configs — shared control-plane DB (import/movement metadata).
  // One call per app: attachConfig({ service }); await xcfg.ready(). See
  // lib/uploader/attach.js. configRequiredEnv spreads into the app's own
  // env.required.js, same convention as @xeplr/auth's requiredEnv.
  attachConfig:      configDb.attachConfig,
  configRequiredEnv: configDb.requiredEnv,

  // WHERE FILES ARE: XEPLR_DATA_DIR, one folder per tenant under it
  // (<root>/<app>/<mtId1>/…). requiredEnv spreads into the app's
  // env.required.js — the root is never defaulted. dataDir.resolve(name)
  // is the one check every file path goes through (lib/dataDir.js).
  requiredEnv:       require('./lib/dataDir').requiredEnv,
  dataDir:           require('./lib/dataDir')
};
