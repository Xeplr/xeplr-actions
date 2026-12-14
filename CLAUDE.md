# @xeplr/actions — map

Named-action registry + safe runner, and the built-in steps (db, file, email, http, export) that
@xeplr/jobs, @xeplr/workflow-engine, @xeplr/imports and BI run. Also the shared DB drivers, the
uploader (rows → table) and the file formats. NOT a server: no routes, no migrations, no `bin`.

## Where things are
- `index.js` — the public surface; every export points at one file below.
- `lib/registry.js` — `register()` (validates `name`, `execute`, `event`, peer `requires`), `get/has/list/clear`.
- `lib/runner.js` — `runAction()` (never throws; a failed action's `err.output` is kept; `applySchema` + `coerceScalars()` + `withTimeout()` + `finish()`), `previewAction()`, `PREVIEW_ROWS`.
- `lib/connections.js` — `resolveConnections()`, `connectionFieldFor()`: `*ConnectionInfoId` → `*Connection` via a host resolver; also inside the items of a top-level list (one level).
- `lib/notify/index.js` — SENDERS as plugins: `registerSender({ name, label, kinds, designOptional?, inputSchema, send })` → registry action `notify-<name>`, `event: 'notify'`; `senders()`, `senderNamed()`, `senderOf()` (built-in senders export this shape), `messageModel()` (lazy `@xeplr/ui-factory/model`, 1.29+), `fill(m, design, data)` (text → `fillText`, slack → `fillSlack`). `lib/notify/slackPost.js` — the ONE Slack posting code (`post`, `slackClient`, `escapeText`, `refuse`) for slack-send and the slack sender.
- `lib/errors.js` — `ActionNotRegisteredError`, `ActionMissingDependencyError`, `TransientError`.
- `lib/dataDir.js` — re-export of `@xeplr/db`'s `dataDir` (XEPLR_DATA_DIR, per-tenant folders).
- `lib/fileNames.js` — `nameFrom()`, `plan()` (ifExists), `safeName()`, `nameInputs()`: how every writing action names files.
- `lib/signIn.js` — `tokenFor()`: API tokens (`login`, `oauth2`, `oauth2-refresh` = browser sign-in's refresh token, `jwt` = Google service account), kept in Redis (sealed) when `XEPLR_RUNS_STORE=redis`; `fromConnection()` maps a connection's `auth`.
- `lib/apiCall.js` — `send()` / `json()`: one API call (address on the connection, sign-in, retries, 401 renewal, stop). Used by `http-request` and the connectors.
- `lib/builtins/index.js` — the catalogue of built-in action modules (keys like `dbMove`, `fileUpload`).
  - `builtins/move.js` — the `move` action: `sourceKind` → `move/readers.js` reader → `capRows` → the host's change (`move/change.js`) → mapping → `move/write.js`; `database` is handed to db-move unchanged (`dbMoveInput`).
  - `builtins/db/` — `fetch.js` (db-fetch, spools NDJSON/Parquet), `push.js` (db-push), `move.js` (db-move: `fetchStream` → `move/write.js writeMoved` in one pass, `buildSourcePlan()`), `procedure.js`, `dump.js`, `list-*.js`, `describe.js`, `columns.js`.
  - `builtins/file/` — `upload.js` (file-upload: `read()` = source → format, stream closed when its rows stop being read (`closing`), a path-mode copy released (`released`); then `upload()`), `read/list/move/delete.js`, `archive.js`, `s3-upload.js`, `drive-upload.js` (a shared-drive folder: `signIn` jwt, resumable pieces, a failed piece resumed from Google's `Range`; `checkFolder` for a connection type's Test).
  - `builtins/connectors/` — `shopify-analytics.js` (ShopifyQL, LIMIT/OFFSET pages), `google-sheets.js` (values.get pages, date columns), `meta-ads.js` (async Insights report, `flatRow`; `rows`: results / actions (`actionRows`) / campaigns·adsets·ads (`readStructure`, `STRUCTURE`)), `google-analytics.js` (GA4 Data API `runReport`, offset pages, `propertyOf`, `refusal`), `shopify-kinds.js` + `meta-kinds.js` + `google-analytics-kinds.js` (a sync's kinds: `syncKinds()`, Shopify's measures per dataset checked against a real store; GA's 11 not yet against a real property) — each exports `read(input, system)` (the rows alone, used by its `execute` and by `move`); `common.js` (`dayRange`, `connectionInputs`, `LIMIT_INPUTS`, `load` = `capRows` → `writeRows`).
  - `builtins/email/*` (IMAP), `send-email.js` (a template → `@xeplr/email` `messagesFor` → `sendCopies()`: one send per copy, headers via the driver's 4th arg `extra`, never from input; `writeRowFiles` = a Table of rows' `files` written as xlsx/csv in scratch, attached, removed after), `push-send.js`, `slack-send.js` (a whole `xeplr-slack` design → ui-factory `fillSlack` → `@xeplr/utils` slack bot/webhook; `when` = `slackWhen`; `lines` = several, each its own connection; fails with `err.output`), `notify.js` (lines → only-when → sender named → kind check → `notify.fill` → sender's `execute({ message, design, data, line, signal, log })`; `NOTIFY_PARTLY_SENT`/`NOTIFY_NOT_SENT`), `notify-slack.js` (the `slack` sender: text escaped / Slack Block Kit, bot or webhook), `notify-email.js` (the `email` sender: text design → `drivers/email` smtp `send(null, …, useSystem)`, `to`/`subject` filled by `fillText`), `notify-api.js` (the `api` sender, `designOptional`: `apiCall.send` with the saved API connection; body = data as received / `{ text }` / both; `{{values}}` in `path` encoded), `http-request.js`, `get-access-token.js`.
  - `builtins/data-operation.js` — filter/pick/compute/sort rows with @xeplr/expression-handler; `toHtml()`/`toText()`.
  - `builtins/export/table.js` (rows → csv/xlsx/pdf/parquet via `formats/writers`), `export/pages.js` (placed blocks → PDF).
  - `builtins/db/query.js`, `spawn-program.js` — comment-only placeholders (export `{}`).
- `lib/move/change.js` — the host's change on the way: `changeOf(system)` (`system.changeRows`, a function, never input), `changedAndMapped(rows, change, mapping, keepOthers)` (read → change → mapping), `mapped`, `keepsOthers(input)` (`otherColumns: 'keep'` → unnamed columns kept, and upload `addColumns` adds them to the table). Used by move.js (each file on its own) and db/move.js (reads every column when changing).
- `lib/move/readers.js` — source kinds (exported as `sources`): `kinds()`, `readerFor(kind)` (`{ kind, label, connection, inputs, read }`), `sample(kind, input, system, n)` (first n rows + columns, then stops the read), `syncKinds(kind)` (a service sync's kinds to tick, each one table; `READERS[kind].syncKinds`), `parts(kind, input, system)` (an Excel file's sheets via `formats.excel.listSheets`, a Google Sheet's tabs via `google-sheets.tabs`; null otherwise). `lib/move/files.js` — files as a source: `listSourceFiles()` (folder + pattern or one file → path/size/modified), `pickNew()` (not loaded or changed), `rowsOfFiles()` (one after another, file column added). `lib/move/write.js` — the write half of every movement: `writeMoved(ctx, { …, open })` (Replace truncate → `open()` → queue + failed-batch lines → `upload()` → summary line), `checkWriteMode`, `rowIdentity`, `truncateIfExists`.
- `lib/drivers/db/index.js` — `getDriver(type)`, `checkDriverRequires()`; `postgres|mysql|mssql|duckdb` (+ `mongo` stub).
  - `postgres.js`, `mysql.js`, `mssql.js`, `duckdb.js` — one common interface: `connect/query/close`, `fetchStream()` (async generator), `build*Sql()`, `coerceValue()`, `getTableSchema()`, `list*()`, `describeDatabase()`, `ensureMovementColumn/ensureUpsertIndex`, `rollbackMovement()`, staging hooks.
  - `stop.js` — `watch(signal, timeoutMs, cancel)`, `throwIfStopped()`, `QUERY_STOPPED`/`QUERY_TIMEOUT` errors.
  - `staging.js` — `stagingFor(dialect)`: staged loads for pg/mysql/mssql (append, Replace, `replaceFrom` range, `replaceFiles` + the `__xeplr_files` record in the same transaction; no staged upsert), `loadedFiles()`. Each driver gives `placeholder`, `filesLedgerSql`, `nowSql`, `transaction(run(sql, params))`. DuckDB has its own `prepareStaging/mergeStaged/committedMovement` in `duckdb.js` (same `replaceFiles`).
  - `procedure.js` — `buildProcedureCall()`, the only place that knows how a procedure is called (db-procedure and db-move).
  - `dateValues.js` (date/localdatetime/instant, all UTC), `describe.js` (`assemble()`), `errorRows.js`, `foreignKeys.js`, `internalTables.js` (`isInternalTable/Column`).
- `lib/drivers/file/` — `getSource()`; `local.js`, `sftp.js` (ssh2-sftp-client; host key REQUIRED — `hostVerifier` vs `hostKey`, refusal names `err.hostKey`; session per call; `openPath` copies to scratch, `release` deletes); `sharepoint/google` stubs. A remote source's login = the saved connection merged into the config (`file-upload` `connection`, move `sourceConnection`).
- `lib/drivers/email/` — `getInboundProvider()` (imap), `getOutboundProvider()` (smtp), `config.js` (IMAP_* env), `files.js`.
- `lib/uploader/toTable.js` — `TARGET_INPUTS`, `writeRows()` (rows → `upload()` with the target inputs; file-upload and the connectors), `capRows()` (`maxRows`).
- `lib/uploader/index.js` — `upload()`, `rollback()`, `wasCommitted()`, `compareToTable()`, `checkMode()` (MODES), `watchWrites()`.
  - `infer.js` (`inferColumns`), `reconcile.js` (`reconcileColumns`, target types win), `meta-store-knex.js` (import_meta), `meta-store-noop.js`, `attach.js` (`attachConfig()` → xeplr_configs, `requiredEnv`).
- `lib/streaming/` — `spool.js` (`spool()`: rows → rotating NDJSON batches → target hooks; `readBatchFile`), `checkpoint.js`, `resume.js`, `utils.js`.
- `lib/formats/index.js` — `getFormat()`, `columnsOf()`, `scanPastedRows()`, `estimateRows()`; readers `csv/excel/json/parquet` (+ `_xlsx-stream.js`, `txt` stub).
  - `pastedRows.js` (Excel cells that swallowed rows), `parquet.js` (`open/writeAll/readRows/columnsOf` through DuckDB), `queryToParquet.js` (`writeQuery()`, pg COPY / DuckDB straight to Parquet), `writers/` (csv, xlsx, pdf, parquet).
- `scripts/upload-file.js` — dev CLI, not published.

## Flow
- Run: host `register(builtins.x)` → `runAction({ name, input, system })` → `coerceScalars` → `applySchema` (drops undeclared fields) → `def.execute({ input, system, metaStore })` → `{ status, output, error, durationMs }`.
- move, files: `listSourceFiles` → `staging.loadedFiles` (not for Replace) → `pickNew` → nothing new = return untouched; else `rowsOfFiles` → `writeMoved` staged with `replaceFiles`.
- move: `builtins/move.js` → `readers.readerFor(sourceKind)` → `database` → db-move; else `reader.read(source + connection + window)` → `mapped` → `capRows` → `move/write.writeMoved` → `upload()`.
- db-move: `builtins/db/move.js execute` → `getDriver(src/target)` → `buildSourcePlan()` (table / query / `procedure.buildProcedureCall`) → `move/write.writeMoved` → `open()`: `src.fetchStream({ signal: system.signal })` → `uploader.upload()` → `streaming.spool` → `SqlQueue` → `target.buildInsertSql` → `metaStore.recordEnd`.
- file-upload: `file/upload.js` → `drivers/file.getSource('local')` → `formats.getFormat(fmt)` → (`expandPastedRows`) → `toTable.writeRows()` → `upload()`.
- connectors: `execute` → async generator of pages (`apiCall.json`, `system.log` per page) → `common.load` → `capRows(maxRows)` → `toTable.writeRows()`.
- upload(): `normalizeOptions` → `checkMode` (TARGET_REFUSED) → `runBootstrap` (create/alter, staging) → spool batches → `enqueueBatch` → `SqlQueue` (@xeplr/utils, bisects a failed batch; refused rows → `recordRefusedRows` → `<t>_import_errors`) → staged `mergeStaged` in one transaction.

## To change X, edit Y
- Add a built-in action → new file under `lib/builtins/` exporting `{ name, inputSchema, execute, preview?/example? }` + a key in `lib/builtins/index.js` + README "Built-in actions".
- Add a DB engine → new `lib/drivers/db/<type>.js` with the full interface + `DRIVERS` in `drivers/db/index.js`; staged Replace via `staging.stagingFor()`; add `stop.<type>.test.js`.
- Type mapping for created columns → driver's `TYPE_MAP` / `dataTypeToLogical()`; inference → `uploader/infer.js`; existing-table reconciliation → `uploader/reconcile.js`.
- How a query is stopped/time-limited on an engine → that driver's `query()`/`fetchStream()` + `stop.watch()` (pg `cancelBackend`, mysql `killQuery`, mssql `request.cancel`, duckdb `interrupt`).
- Read-only behaviour for user SQL → driver `connect()` (`readOnly`) and `query()`.
- Which files DuckDB may open/read → `duckdb.js` `rootOf()`/`confinedFile()` (the file) and `lockDown()` (`enable_external_access`, `allowed_directories` when `trusted`, `lock_configuration`).
- Date/time handling across zones → `drivers/db/dateValues.js` (never per-driver).
- Import modes new/append/replace → `uploader/index.js` `MODES`, `checkMode()`; staging → `drivers/db/staging.js` or `duckdb.js mergeStaged()`.
- A new file format to read → `lib/formats/<fmt>.js` + `FORMATS` in `formats/index.js`; to write → `formats/writers/` + `writers/index.js`.
- Output file naming / name-taken rule → `lib/fileNames.js`.
- Procedure call syntax → `drivers/db/procedure.js buildProcedureCall()`.
- Saved-connection swap → `lib/connections.js`; token login → `lib/signIn.js`; the call/retry → `lib/apiCall.js`.
- A new service reader → `builtins/connectors/<name>.js` on `common.js`, exporting `read(input, system)` + key in `builtins/index.js` + a kind in `move/readers.js` `READERS` + README "Reading a service into a table" + a live test in `test/builtins/connectors.live.test.js` (skipped without its test account).
- What a host may do to the rows before they are written → `move/change.js` (`system.changeRows`); BI's is its report designer.
- How every movement writes, logs a failed batch or counts → `move/write.js` (db-move and move both use it; never a second copy).
- import_meta columns → `uploader/meta-store-knex.js` (table itself is created by `@xeplr/db` config migrations).
- A new sender (SMS, chat app) → a `lib/builtins/notify-<x>.js` exporting `notify.senderOf({...})` + a key in `builtins/index.js` (or an app's own `registerSender`); a new design kind to fill → `lib/notify/index.js` `fill()`
- Rows-between-steps step → `builtins/data-operation.js`.

## Rules and traps
- `applySchema` strips undeclared input; host-filled fields (`connection`, `dbType`) must stay declared (`system: true`) or they vanish before `execute`.
- Every new query path takes `signal` + `timeoutMs` and passes them to the driver; the cancel must reach the DB (workspace CLAUDE.md "No query runs that nobody needs"). Tests check `pg_stat_activity` / `sys.dm_exec_requests` / processlist.
- Peer deps (`pg`, `mysql2`, `mssql`, `@duckdb/node-api`, `imapflow`, `nodemailer`, `fflate`, `pdfkit`, aws-sdk) are lazy: `requires` on the driver/format, checked at run (`checkDriverRequires`, `checkFormatRequires`). Never `require` them at module top.
- DuckDB files: only inside `root` (default `dataDir.tenantFolder()`, so no tenant = nothing opens); external access off + config locked after open; `trusted: true` only for our own SQL that reads files (Parquet readers, `writeQuery`, a host's cube build), confined to `root`. Cache key = file + mode + root. Paths DuckDB reads must be real paths (it compares text with `root`). Tests: temp files live in the tenant folder (`setup-data-dir.cjs` points `TMPDIR` there; `XEPLR_TEST_OUTSIDE_DIR` is outside); a child process passes `root`.
- DuckDB: read-only unless `access: 'rw'`; UTC always; read-write open runs CHECKPOINT, drops all indexes, refuses CREATE INDEX (`guardOnOpen`, `refuseIndex`) — README "A written DuckDB file keeps no index". Values come out plain (`plainDeep`, no BigInt).
- Framework columns `__xeplr_id__`, `__xeplr_movement_id__` and tables `_import_errors`, `__xeplr_staging`, `__xeplr_loads`, `__xeplr_files` are never carried to another table; keep `internalTables.js` and `reconcile.js INTERNAL_COLS` in step.
- Rollback refused for upsert movements and for Replace; `upsert` without `primaryKeys` refused. Half-open windows `from <= x < to`.
- Batch size capped by driver `maxParams` (`safeBatchSize`). Logs never carry row values.
- Files only under `dataDir` (tenant from context, never from input); `meta-store-knex` needs `service` + `applicationId` (xeplr_configs is application-scoped).
- Connectors: a picked name goes into report text only if it is a plain name (`NAME`); Meta's version is in the connection's `baseUrl`, never in code; `paging.next` is a whole URL and must stay on the connection's origin (`apiCall.addressOf`).
- Message ids are folder-scoped and change on move: move the mail last.
- Backend style: `var`, CommonJS, timers `.unref()` (see `stop.watch`).

## Test
- `npm test` = `node --test --test-concurrency=1 --require ./test/setup-data-dir.cjs "test/**/*.test.js"`. `setup-data-dir.cjs` makes a temp XEPLR_DATA_DIR and registers app `xeplr-actions-test`.
- DB suites read `PG_*`, `MYSQL_*`, `MSSQL_*` (HOST/PORT/USER/PASSWORD) via `test/helpers/databases.js testWith()`: unset HOST = skipped, set but refused = fail. Local: `PG_HOST=localhost PG_PORT=5432 PG_USER=vikasbhandari PG_PASSWORD= MSSQL_HOST=127.0.0.1 MSSQL_PORT=1433 MSSQL_USER=sa MSSQL_PASSWORD=<ask the user> npm test`. They share database `xeplr_actions_test` (hence concurrency 1).
- Live service tests (`test/builtins/connectors.live.test.js`) skip without their test account; their `// @live-only <file> when <VARS>` lines tell the pre-commit coverage gate to count those files as passed then.
- Every database test reads the same `PG_*`, `MYSQL_*`, `MSSQL_*` through `test/helpers/databases.js` (no `PGHOST`, no `*_TEST_URL`); CI (`.github/workflows/ci.yml`) starts Postgres, MySQL, SQL Server, SFTP and Redis, so those suites run there too (only the live service tests skip). `test/db-move.live.js` is manual, not in `npm test`.
- Coverage: `test/drivers/*` (per engine, `stop.*.test.js` = DB-side cancel), `test/uploader/*`, `import-modes`, `staged-load`, `duckdb-index-guard` (kills a real writer), `formats/*`, `builtins/move.test.js` (files/database into Postgres + DuckDB, modes, maxRows, sample), `builtins/sync-kinds.test.js` (sync kinds; Meta actions/campaigns against a local Graph stand-in), `builtins/google-analytics.test.js` (runReport against a local Google stand-in: pages, values, limits, refusals; GA's 11 kinds), `move-parts.test.js` (sources.parts: a real two-sheet .xlsx, Google tabs from a local server; no DB), `move-files.test.js` (each file once, changed file, Replace, a failed move, `replaceFrom` — on all four databases), `builtins/*` (`builtins/notify.test.js`: senders, plugin, only-when, escaping, against a local fake Slack; `builtins/notify-email-api.test.js`: email to a local SMTP server through `@xeplr/utils`, api to a local HTTP server with a bearer token, every refusal), `data-dir.test.js` (tenant isolation), `drivers/duckdb-confine.test.js` (DuckDB root + external access), `dates-across-zones`.
