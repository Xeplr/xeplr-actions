# @xeplr/actions

**A registry of named actions with typed inputs, a runner that never throws, and the built-in actions xeplr uses to move data and handle mail.** An action is `{ name, inputSchema, execute }`; `runAction` validates the input against the schema, calls `execute`, and hands back `{ status, output, error, durationMs }`.

Use it directly for one-off programmatic runs, or through [`@xeplr/jobs`](https://www.npmjs.com/package/@xeplr/jobs) (scheduled and manual runs) and workflow steps, which look actions up by name. The built-ins cover database reads, writes and movements across Postgres, MySQL, SQL Server and DuckDB, stored procedures, CSV/Excel/JSON file loads, and IMAP/SMTP email. The primitives underneath — the uploader, spool, drivers and parsers — are exported for code that needs them without an action around them.

## Install

```sh
npm i @xeplr/actions @xeplr/db @xeplr/utils
```

`require('@xeplr/actions')` loads `@xeplr/db` and `@xeplr/utils` at load time (via `attachConfig` and the db/file built-ins), so both must be installed. `@xeplr/db` is not declared in `package.json`; `@xeplr/utils` is declared as an optional peer. Dependency: `@xeplr/schema-handler`.

Everything else is an **optional peer**, required only when an action actually uses it:

| peer | needed for |
|---|---|
| `pg` | `dbType: 'postgres'` |
| `mysql2` | `dbType: 'mysql'` |
| `mssql` | `dbType: 'mssql'` |
| `@duckdb/node-api` (1.5.5-r.3) | `dbType: 'duckdb'` |
| `csv-parse` | `format: 'csv'` |
| `unzipper`, `saxes` | `format: 'excel'` (.xlsx) |
| `imapflow` | every inbound email action |
| `mailparser` | `email-read` (unless `body: 'none'`), `email-download-attachments` |
| `nodemailer` (^10.0.13 — up to 10.0.5 has high-severity advisories) | `email-send` with its own connection |
| `@xeplr/email` | `email-send` with `templateName` |
| `@xeplr/push` | `push-send` (the host sets it up at boot: `push.init({ knex })`) |
| `@xeplr/ui-factory` (1.28+; 1.29+ for `notify`), `@xeplr/utils` (2.3+) | `slack-send`, `notify` (the message models, posting to Slack, and the `email` sender's mail service) |
| `knex` | the knex meta store |
| `mongodb`, `ssh2-sftp-client`, `exceljs` | declared; their drivers and sources are on the roadmap |

A missing peer fails with the `npm install …` line to run, when the action runs (or at `register()` for an action's own `requires`).

## Quick start

```js
var actions = require('@xeplr/actions')

// Your own action
actions.register({
  name: 'say-hello',
  description: 'Greets someone',
  inputSchema: [{ name: 'who', type: 'string', required: true }],
  execute: async function ({ input, system }) { return { said: 'hello ' + input.who } }
})

var result = await actions.runAction({ name: 'say-hello', input: { who: 'Ada' } })
// { status: 'success', output: { said: 'hello Ada' }, error: null, durationMs: 1 }

// A built-in, without registering it
var moved = await actions.runAction(actions.builtins.dbMove, {
  sourceDbType: 'postgres', sourceConnection: { host, port, user, password, database: 'app' },
  table: 'orders',
  targetDbType: 'postgres', targetConnection: { host, port, user, password, database: 'warehouse' },
  targetTable: 'orders_copy',
  writeMode: 'upsert', primaryKeys: ['id'],
  window: { column: 'updated_at', from: '2026-08-01', to: '2026-09-01' }
})
```

## API

| export | what |
|---|---|
| `register(def)` / `register(name, def)` | Add an action. Throws without `name` or `execute`, or with a `requires` module that is not installed (`ActionMissingDependencyError`). Re-registering a name replaces it. |
| `get(name)` / `has(name)` | Look one up. |
| `list()` | `[{ name, description, inputSchema, outputSchema, requires, event, preview, example }]` — serializable, for an actions endpoint. `event` is `null` for an ordinary action; `preview` is `true` when the action can be previewed (the function itself never leaves the process). |
| `clear()` | Empty the registry. |
| `runAction({ name, input, system?, timeoutMs? })` | Run a registered action. Never throws. |
| `runAction(nameOrDef, input, { system, timeoutMs, metaStore }?)` | Same, by name or with an action module directly. |
| `previewAction({ name, input, system? })` / `previewAction(nameOrDef, input, opts?)` | What the step **would** hand on, without running it — see [Previews](#previews-what-a-step-would-hand-on). Never calls `execute`. Never throws. |
| `PREVIEW_ROWS` | `5`: how many rows or items a preview reads. |
| `ActionNotRegisteredError` | Returned (in `error`) for an unknown name. |
| `ActionMissingDependencyError` | Thrown by `register()` for a missing `requires` module. |
| `TransientError` | For an action to signal "retry me". Nothing in this package (or `@xeplr/jobs`) acts on it yet. |
| `builtins` | The built-in action modules — see [Built-in actions](#built-in-actions). |
| `uploader` | `{ upload, rollback, wasCommitted, inferColumns, inferColumnType, makeMetaStore, setVersioning, runOf }` — see [Uploader](#uploader) and [The versions plug-in point](#the-versions-plug-in-point). |
| `inferColumns(rows)` | `[{ name, type }]` from sample rows. |
| `streaming` | `{ spool, resume, readBatchFile, checkpoint }` — rows to rotating NDJSON batch files with ordered hooks and resumable checkpoints. |
| `drivers.db` | `{ getDriver(type), checkDriverRequires, SUPPORTED }` — `postgres`, `mysql`, `mssql`, `mongo`, `duckdb`. |
| `drivers.file` | `{ getSource(type), checkSourceRequires, SUPPORTED }` — `local`, `sharepoint`, `google`, `sftp`. |
| `formats` | `{ getFormat(type), checkFormatRequires, SUPPORTED }` — `excel`, `csv`, `txt`, `json`, `parquet`. |
| `parquet` | `{ open, writeAll, writeQuery, readRows, columnsOf, isParquet }` — rows to a folder of Parquet parts and back, through DuckDB; `writeQuery` has the database write a query's rows itself. See [Parquet](#parquet-the-hand-off-to-python-and-warehouses). |
| `attachConfig({ service, applicationId? })` | Connect to the shared `xeplr_configs` database; see [Movement metadata](#movement-metadata-xeplr_configs). |
| `configRequiredEnv` | `['XCFG_DB_NAME']` — spread into your app's required-env list. |

### An action

| field | |
|---|---|
| `name` | Required. |
| `description` | Text for pickers. |
| `inputSchema` | `[{ name, type, required, default, description, order, ... }]`, validated by `@xeplr/schema-handler` `applySchema`. Built-ins also use `group`, `showWhen`, `system`, `options`, `optionsFrom`, `dependsOn`, `label`, `hidden` (left out of a form unless a value is already set), `suggestFrom` / `suggestWith` (a host option source that suggests values, asked with the named sibling inputs; `db-procedure`'s parameters ask `procedureParams` with the connection, database and procedure) and `stepsOf` (an action name: offer the steps of that action in the same workflow, as `{steps.<key>.output}` — `http-request`'s `signInWith` names `get-access-token`) `noneLabel` (what a dropdown's empty choice says: `email-send`'s "Write it here"), `multiline` (a long text, shown as a box of several lines: an email's `html` and `text`, a push's `body`, the SQL of `db-fetch` and `db-move`, Shopify's query) and `control` (`'parameters'`: `[{ name, value }]` shown as rows, a value fixed or bound to the run's window: `{window.from}` / `{window.to}`, see `@xeplr/jobs`; `'columns'`: a file's columns ticked, named and typed over the rows' own; `'sql'`: a query a host may offer its SQL editor for — `db-fetch` and `db-move`'s SQL), `allowNew` (a list that also takes a name not in it: `db-push`'s table, `'a new table'`), `columnsOf` (a field holding column names, or columns, of the rows another field holds: `db-push`'s key columns, `export-table`'s columns — ticked from those rows, never typed) `takesRows` (a rows field that starts as the rows coming in) and `choices` (a list field's known values, ticked in a form — never `options`, which a whole list could not match: Meta's measures and splits) — hints for a form. The service readers' target table is picked from the target database (`optionsFrom: 'tables'`, `allowNew`) and their write mode has labels; validation treats every field the same. |
| `outputSchema` | Optional documentation of the return value. |
| `preview({ input, system })` | Optional. Resolves to `{ output, rows? }`: what `execute` would return, read **without a side effect** — at most `PREVIEW_ROWS` rows or items, never a write, a send, a move or a delete. Only for an action that can read safely. |
| `readOnly` | Optional, `true` or `false` (default `false`). `true` says the action only reads: never a write, a send, a move or a delete. Kept by `register()` and shown by `list()`. A caller that must change nothing runs only actions that say so: Ask's answers (`@xeplr-bi/ask-engine`) refuse any other. Anything but a boolean is refused at `register()`. |
| `example` | Optional. For an action that writes or sends: its output with example values, so a designer can show the shape without running it. |
| `requires` | Module names checked with `require.resolve` at `register()`. |
| `execute({ input, system, metaStore })` | Returns (or resolves to) the output. |
| `event` | Optional. Makes this a **screen function** rather than a step: the event it is written for — `beforeLoad`, `beforeSave`, `afterSave`, `beforeDelete`, `onError` (run by `@xeplr/factory` around a screen's records) or `decide` (run by `@xeplr/workflow-engine` to choose a flow's next step). A screen names one per event and pickers offer only the functions for that event. It is called with the event's context — `execute(ctx)`, not `{ input, system }` — and never as a workflow step. |

### `runAction` result

```js
{ status: 'success' | 'failed', output, error: { name, message, stack?, details?, actionName? } | null, durationMs }
```

An unknown action, invalid input, a thrown or rejected `execute`, and a timeout (`timeoutMs`, message `Action timed out after Nms`) all come back as `status: 'failed'`. A timeout does not cancel the running work.

### Previews: what a step would hand on

A workflow designer shows a step's output before anything has run, so later steps can pick from it. Typing an example by hand was the only way, even where the output can simply be read. `previewAction` reads it instead, and **only ever calls an action's `preview`, never its `execute`**:

```js
{ status: 'success' | 'example' | 'failed', output, rows, error, durationMs }
```

- `success`: `output` is what the step would hand on (its shape, sample values); `rows` the first few rows or items when it reads some.
- `example`: the action has no preview (it writes or sends); `output` is its declared `example`, or `null`. **Nothing ran.**
- `failed`: the input is incomplete or the read failed; `error` says which.

The input is checked exactly as a run checks it.

| previewed (reads, up to 5) | example only (writes or sends; never run) |
|---|---|
| `db-fetch` (through the run's own cursor, then stops; nothing spooled), `db-list-tables` / `-views` / `-procedures` / `-columns` / `-foreign-keys`, `file-list`, `file-read`, `data-operation` (the run itself: it only computes), `email-read` (the mailbox opened **read-only**, IMAP `EXAMINE`, so nothing is marked read) | `file-move`, `file-delete`, `email-send`, `push-send`, `email-move`, `email-delete`, `email-download-email`, `email-download-attachments`, `export-table`, `export-pages`, `db-procedure` (a procedure may write) |

Neither: `db-push`, `db-move`, `http-request` (an outside system, which may change something), `spawn-program`, `file-upload`; a designer asks for an example by hand. `test/previews.test.js` checks it on a real folder, file and Postgres: five rows read and no file spooled, the real count kept, a deleting step's file still there.

## Built-in actions

Register the ones you want (`register(actions.builtins.dbFetch)`) or pass a module straight to `runAction`. `@xeplr/jobs` registers all implemented ones except `spawnProgram` and `dbMove`.

| key | action name | does |
|---|---|---|
| `dataOperation` | `data-operation` | From a list of rows, make the list the next step needs — keep some rows, pick and rename columns, compute new ones, sort, optionally render. See [Data operation](#data-operation). |
| `exportTable` | `export-table` | Rows to a **CSV, Excel (.xlsx), PDF or Parquet** file. See [Export](#export). |
| `exportPages` | `export-pages` | Pages of placed blocks (text, tables, images, shapes) to a PDF — a dashboard as it looked. See [Export](#export). |
| `dbFetch` | `db-fetch` | Stream rows from a table (`mode: 'table'`) or SQL (`mode: 'query'`, `params`). On a form, **Read** is a choice of the two (`options`, any other value refused), the table is picked from the chosen database (`optionsFrom: 'tables'`, `dependsOn: 'dbInfoId'`: the host serves the list), and each choice asks only its own fields (`showWhen`). **Read has no default:** left unset, a step that gives SQL reads its SQL and one that names a table reads the table. Default `streaming_mode: true` → NDJSON file `{ filePath, format: 'jsonl', bytes, rows }`; with `format: 'parquet'` a folder of typed Parquet parts `{ filePath, format: 'parquet', parts, bytes, rows }` (see [Parquet](#parquet-the-hand-off-to-python-and-warehouses)); `false` → `{ rows, rowCount }`. |
| `dbPush` | `db-push` | Write `rows`, or a `filePath` — NDJSON, a `.parquet` file or a folder of Parquet parts — into `targetTable` through the uploader. A Parquet source declares its column types, so the target gets them instead of types guessed from values. `primaryKeys` → upsert. |
| `dbMove` | `db-move` | One window of rows from a source table, query or procedure into a target table in one streamed pass. See [db-move](#db-move). |
| `move` | `move` | One window of rows into a table from **any kind of source** — a database (handed to `db-move`), files, Google Sheets, Shopify or Meta Ads — with the same mapping, write modes, log and counts. See [move: any source into a table](#move-any-source-into-a-table). |
| `dbDump` | `db-dump` | A whole database to one backup file with its own dump program: `pg_dump -Fc` (Postgres, `.dump`) or `mysqldump` (MySQL, `.sql.gz`). See [Backups](#backups-db-dump-folder-archive-and-s3-upload). |
| `dbProcedure` | `db-procedure` | Call a stored procedure; returns `{ rows, rowCount, procedure, sql }`. See [db-procedure](#db-procedure). |
| `dbListTables` | `db-list-tables` | `{ tables }` — base tables in a schema/database. **SQL Server, no `schema` given:** a table outside the login's default schema is named `Schema.Table` (`HumanResources.Employee`), one in it stays bare (`AWBuildVersion`), so a name saved before means the same table. Views (`db-list-views`) and foreign keys follow the same rule, and the driver's `getTableSchema` and `quoteTable` (`[HumanResources].[Employee]`, used by `db-fetch` / `db-move` to read a picked table) accept it. Without this, reading the table looked in `dbo`: "Invalid object name 'Employee'". |
| `dbListViews` | `db-list-views` | `{ views }`. |
| `dbListProcedures` | `db-list-procedures` | `{ procedures }` (functions excluded). |
| `dbListColumns` | `db-list-columns` | `{ columns }` — `name`, `dataType`, `udtName` and `maxLength` (characters; `-1` is SQL Server `(max)`, `null` when it has none) for one table. |
| `dbListForeignKeys` | `db-list-foreign-keys` | `{ foreignKeys }` — each foreign key between the tables of a schema/database: `{ name, table, columns, refTable, refColumns }`, a composite key's columns in key order. Only keys whose **both** tables are in the schema `db-list-tables` lists, so every name is one it returns. Postgres (`public`), MySQL (the connection's database), SQL Server (every schema unless `schema`), DuckDB (`main`). What the BI dataset canvas joins two tables on without asking. |
| `dbDescribe` | `db-describe` | `{ tables, foreignKeys }` — a whole database's structure from its catalogue only, never a row of data. Each table: `{ schema, name, description, columns: [{ name, dataType, nullable, primaryKey, description }] }`. Each key: `{ name, schema, table, columns, refSchema, refTable, refColumns }`. Descriptions are the database's own comments (SQL Server `MS_Description`, Postgres/DuckDB `COMMENT ON`, MySQL `COMMENT`), `null` when none. Every schema but the system ones unless `schema` (MySQL: the connection's database); a few queries however many tables. What a schema digest for a language model is built from. Driver function: `describeDatabase(pool, schema)`. |
| `fileUpload` | `file-upload` | Read a file (`sourceType`, `sourcePath`), parse it (`format`), load it into `targetTable` (`dbType`, `dbConnection`) as a New table, Append or Replace (`mode`, see [Import modes](#import-modes)). Passes `system.onProgress` (`{ rowsRead, batches, rowsWritten }`, per batch) and `system.signal` (stop) to the uploader, as `db-move` does. |
| `sendEmail` | `email-send` | Send one message. See [Email](#email). |
| `slackSend` | `slack-send` | A Slack message designed in the Slack designer (`@xeplr/ui-factory`), filled with `data`, posted through a saved Slack connection (`slackConnectionInfoId`): a **bot** into `channel`, or a **webhook** into its own channel. `when` — rules that must all hold, or nothing is posted (skipped). `lines` — several messages at once, each `{ message, slackConnectionInfoId, channel, when, label }` with the same `data`. Returns `{ sent, skipped, failed, lines }`. See [Slack](#slack-slack-send). |
| `notify` | `notify` | A designed message — a **text** design or a Slack design from `@xeplr/ui-factory` — filled with `data` and posted by the **sender** each line names. `lines: [{ label, design, sender, when, …the sender's own fields }]`; senders are plugins (`registerSender`). Returns `{ sent, skipped, failed, lines }`. See [Notify](#notify-a-design-by-any-sender). |
| `notifySlack` | `notify-slack` | The `slack` sender for `notify` (event `notify`, not a step): a bot into `channel` or a webhook, through a saved connection (`connectionInfoId`). |
| `notifyEmail` | `notify-email` | The `email` sender for `notify`: a text design as an email through the install's own mail service (`@xeplr/utils`), `to` and `subject` with `{{values}}`. |
| `notifyApi` | `notify-api` | The `api` sender for `notify`: hands the call on to another system's API through a saved API connection — the call as received, the design's words, or both. No design needed for the first. |
| `notifyWhatsapp` | `notify-whatsapp` | The `whatsapp` sender for `notify`: a WhatsApp message from the business number of a saved WhatsApp connection (Meta's Cloud API) — an approved template with `{{values}}`, or a text design's words within 24 hours of the person writing. No design needed for a template. |
| `notifyAction` | `notify-action` | The `action` sender for `notify`: hands the **whole call** to an action the app registered for calls (`event: 'call'`), which decides what to do with it — save it to a database, anything. The line names only the action (`actionName`); `callActions()` lists those offered. |
| `notifyDatabase` | `notify-database` | The `database` sender for `notify`: one call → one row in a table of a saved database connection (PostgreSQL, MySQL, SQL Server). Each call adds a row, or updates the row with the same key (adding one when there is none); `columns: [{ column, from }]` says which value of the call goes where (`$received` = the time it came, `$newId` = a new unique id when the row is added). |
| `pushSend` | `push-send` | A push notification on people's phones and computers, even with the app closed, by `emails` and/or `userIds`: `title` (required), `body`, `url` (a page of the app a tap opens), `tag`. Returns `{ devices, sent, removed, failed }`. Through [`@xeplr/push`](https://www.npmjs.com/package/@xeplr/push), which the host sets up. |
| `emailRead` | `email-read` | List messages, newest first, with `unread_only`, `limit` (1–1000, default 50), `since`, `from_equals`, `from_contains`, `subject_contains`, `body: 'full' \| 'text' \| 'none'`, optional NDJSON spooling. |
| `emailMove` | `email-move` | Move a message (`messageId`, `folder`) to `toFolder`. |
| `emailDelete` | `email-delete` | Flag `\Deleted` **and expunge** — permanent, not a move to Trash. |
| `emailDownloadEmail` | `email-download-email` | Stream the raw message to an `.eml` file, named by `fileName`. `{ count, saved[], path, existing[] }`. |
| `emailDownloadAttachments` | `email-download-attachments` | Save attachments, optionally filtered by `extension` / `filenameContains`, named by `fileName` (see [Saving files](#saving-files-names-and-a-name-already-taken)). `{ count, saved[], path, skipped, existing[] }`. |
| `fileList` | `file-list` | The files in a folder, optionally matching `pattern` (`*.csv`, `Bank-2026-??.pdf`), sorted by name or date. `{ files[{ name, path, size, modifiedAt }], count }`. "Is it there?" is the exact name and `count`. See [Where files are](#where-files-are-one-data-root-a-folder-per-tenant). |
| `s3Upload` | `s3-upload` | One file to an S3 bucket (or an S3-compatible `endpoint`), in parts, with a SHA-256 checksum. Only writes. See [Backups](#backups-db-dump-folder-archive-and-s3-upload). |
| `s3UploadLink` | `s3-upload-link` | A link that PUTs one file straight into an S3 bucket — for a workflow to email or hand on. Signed for its key, type and (when given) exact size; a day by default, 7 days at most. See [Signed S3 links](#signed-s3-links-straight-to-and-from-the-bucket). |
| `s3DownloadLink` | `s3-download-link` | A link that downloads one file from an S3 bucket, saved under `fileName`. See [Signed S3 links](#signed-s3-links-straight-to-and-from-the-bucket). |
| `driveUpload` | `drive-upload` | One file to a folder of a Google Workspace shared drive, signed in with a service account key; resumable, in 8 MB pieces, a failed piece resumed where Google got to. See [Backups](#backups-db-dump-folder-archive-and-s3-upload). |
| `driveUploadLink` | `drive-upload-link` | An address that PUTs one file straight into a Google Drive folder — a browser's recording, a partner's export — with either kind of Drive connection; the bytes never pass through the server. The Drive twin of `s3-upload-link`. See [drive-upload-link](#drive-upload-link-straight-into-a-drive-folder). |
| `videoCompress` | `video-compress` | A video in the tenant's folder made smaller before it is stored (S3, Drive): H.264 MP4 (or VP9 WebM) at a set quality with a bitrate ceiling, never bigger than the source. Needs ffmpeg. See [video-compress](#video-compress-a-recording-made-smaller-before-it-is-stored). |
| `folderArchive` | `folder-archive` | A folder of the tenant's own data folder to one `.tar.gz` (`tar`, no shell); its `backups/` and `tmp/` always left out. See [Backups](#backups-db-dump-folder-archive-and-s3-upload). |
| `fileRead` | `file-read` | A CSV, text, Excel, JSON or NDJSON file as rows (format from the extension). `{ rows, count, columns, truncated }`, at most `maxRows` (50,000). |
| `fileMove` | `file-move` | Move or copy a file into a folder (made if missing) or to a new name; `ifExists` as every saving step. `{ path, name, moved, skipped }`. |
| `fileDelete` | `file-delete` | Delete one file, **permanently** (no trash; `file-move` to a "processed" folder is the reversible one). Never a folder. `ifMissing`: `fail` (default) or `skip`. `{ path, deleted, skipped }`. |
| `httpRequest` | `http-request` | Call another system's API: `method`, `path`, `query`, `body`, `headers`, signing in with a saved connection or a token from `get-access-token` (`signInWith`). `{ status, ok, body, headers }`. See [Calling an API](#calling-an-api-http-request). |
| `getAccessToken` | `get-access-token` | Sign in to an API once and keep the token: `loginUrl`, `body` (the login), `tokenPath`. `{ token, expiresAt, header, prefix, value, origin, ref }` for the next API steps. See [Getting a token](#getting-a-token-get-access-token). |
| `shopifyAnalytics` | `shopify-analytics` | A Shopify store's analytics (sessions, sales, conversion, traffic, …) with ShopifyQL, **picked** (`dataset`, `measures`, `groupBy`, `timeGrain`) or **typed** (`shopifyql`), into a table. See [Reading a service into a table](#reading-a-service-into-a-table-shopify-google-sheets-meta-ads). |
| `googleSheets` | `google-sheets` | One tab of a Google Sheet (`spreadsheet` link, `sheet` tab, `headerRow`) into a table; date cells as dates. **No connection** = a sheet shared as "Anyone with the link", read by its link alone. `afterRow` = only the rows after those already brought. See [A Google Sheet by its link, and only its new rows](#a-google-sheet-by-its-link-and-only-its-new-rows). |
| `metaAds` | `meta-ads` | Meta (Facebook / Instagram) ad results (`adAccountIds`, `rows`, `level`, `fields`, `breakdowns`, `timeIncrement`) into a table, through a background report — or actions as rows, or the account's campaigns / ad sets / ads (`rows`). |
| `googleAnalytics` | `google-analytics` | A Google Analytics 4 property's report (`propertyId`, `dimensions` ≤ 9, `metrics` ≤ 10, `since`/`until`) into a table, through the Data API's `runReport`. See [Reading a service into a table](#reading-a-service-into-a-table-shopify-google-sheets-meta-ads-google-analytics). |
| `spawnProgram`, `dbQuery` | — | **Placeholders.** Empty modules with no `name` or `execute`; `register()` rejects them. |

### Connections

The db actions `db-fetch`, `db-push` and `db-procedure` accept a connection two ways:

- `connectionInfoId` (+ `dbInfoId`) — ids of a saved connection. The action does not resolve these; a host does, before `runAction` (e.g. `@xeplr/jobs` `resolveConnection`, which turns `connectionInfoId` into `connection` and `dbType`).
- `connection: { host, port, user, password, database }` and `dbType` — literal, for scripts, tests and callers with no host.

`db-move` takes literal `sourceConnection` / `targetConnection`; `file-upload` takes `dbConnection`. **Any of them can be named by a saved connection instead:** `<field>InfoId` (`dbConnectionInfoId`, `sourceConnectionInfoId`; plain `connection` is `connectionInfoId`), turned into the login by `resolveConnections` with a host's resolver, and the database type goes into the type field the action declares (`connection` and `dbConnection` → `dbType`, `sourceConnection` → `sourceDbType`). A designer (the X-Flow step form) can therefore offer a saved-connection dropdown for every database login field, whether or not the action declares an id field for it. A DuckDB connection is `{ file, access?: 'ro' | 'rw', openTimeoutMs?: 60000, maxConnections?: 4, keepIndexes?: false }` (see [A written DuckDB file keeps no index](#a-written-duckdb-file-keeps-no-index)).

### db-move

| input | meaning |
|---|---|
| `mode` | `table` (default) → `SELECT … FROM table`; `query` → `SELECT … FROM (sql) AS __src`; `procedure` → `sql` is the procedure name. |
| `columns` | `[{ from, to }]`. For table/query this becomes `SELECT "from" AS "to"`; for a procedure rows are renamed in JS and **unmapped columns are dropped**. Omitted = all columns. |
| `writeMode` | `append` (default), `replace` (TRUNCATE the target first if it exists, DELETE if TRUNCATE fails), `upsert` (**requires** `primaryKeys`). |
| `window` | `{ column, from, to }` → `column >= from AND column < to` (a null edge is left out). `{ columns: [{ column, from }] }` → OR of `column >= from` (null `from`s left out). For a procedure: `{ from, to, fromParam, toParam }`, passed as parameters. A window with none of `column`, `columns`, `fromParam`, `toParam` is treated as no window. |
| `where` | Raw SQL condition, ANDed with the window in parentheses, run on the source. Not parameterised. Ignored for `mode: 'procedure'`. |
| `ordered` | Read in the order of the window's column (`ORDER BY column`) and write **one batch at a time**. Empty (default) = on for a table or query whose window has **one column and no `to`** — continuing from a value — that is neither `staged` nor a Replace; `false` = never; `true` = always (refused for a procedure or several columns). See [A stopped run, then "continue from the highest value"](#a-stopped-run-then-continue-from-the-highest-value). |
| `replaceFrom` | `{ column }` with `staged`: the final move deletes target rows from the earliest staged value of `column` on, before inserting the staged ones — see [Staged loads](#staged-loads). |
| `staged` | `true`: write into `<targetTable>__xeplr_staging` and move it into the target in one transaction at the end (see [Staged loads](#staged-loads)). Every target, upserts included. Default `false`, except that **every DuckDB upsert is staged** whatever this says, and a load the [versions plug-in](#the-versions-plug-in-point) keeps is staged. |
| `movementId` | Correlation key. Default `system.occurrenceId`, else `mv_<id>`. |
| `batchSize`, `concurrency` | Default 5000 and 4 (1 when `ordered`). |

The read takes `system.signal`, so a stop cancels the source query in its database (an `ORDER BY` or a `GROUP BY` can keep it busy before the first row comes back); a stopped movement always ends with code `STOPPED`.

#### A stopped run, then "continue from the highest value"

A run that continues from a value (BI's "continue from what is loaded": `window: { column, from: <the copy's MAX> }`) writes as it goes, so a stopped run leaves what it got to. Read unordered, that is a scatter: the copy's highest value sits far above rows that never arrived, and the next run, starting from it, skips them for good — 181,000 of 200,000 rows on a test table. Read in order of the column, with one batch written at a time (several in flight could land out of order), a stopped run leaves only the oldest rows, and the next run carries on with no gap. That is the default for such a window (`ordered`); `test/builtins/db-move-ordered.test.js` stops a first load on Postgres, MySQL and SQL Server both ways.

Limits: a window over several columns (`columns`) is not ordered — a row cannot be in the order of two columns at once — and still has the gap; use one column, or a staged load. Rows whose column is empty are only read by a run with no `from`. Without an index on the column, the source sorts before the first row comes back.

For `mode: 'table'` the source's declared column types (`getTableSchema`) are passed to the uploader instead of inferring from values. Returns the uploader result plus `{ movementId, writeMode, truncated, window, sourceSql }`. If `system.log(message, meta)` is supplied it receives one line per step (source, target, columns, write mode, window, SQL, each failed batch with a sample row's primary key, and a summary) — identifiers and counts only, never parameter values or row contents. `system.onProgress` is forwarded to the uploader.

### move: any source into a table

`move` is what a "Move data" screen runs: one action whatever the rows come from. `sourceKind` picks the reader; everything after the read is shared with `db-move` (`lib/move/write.js`): Replace empties the target first, Append, Upsert (refused without `primaryKeys`), `staged`, `replaceFrom`, the movement id on every row (for rollback), a line per failed batch with one row's key, and the summary line with every count.

| input | meaning |
|---|---|
| `sourceKind` | `database` · `files` · `google-sheets` · `shopify` · `meta-ads` · `google-analytics` |
| `sourceConnectionInfoId` | The saved connection the source reads through: a database login, or an API connection for the services. The host swaps it for `sourceConnection` (and `sourceDbType`), as for every action. Files need none. |
| `source` | The kind's own settings — what `sources.readerFor(kind).inputs` lists. `database`: `mode`, `table`, `sql`, `params`, `where` (as `db-move`). `files`: `sourceType` (`local` or `sftp`, whose login is `sourceConnectionInfoId`), `folder` + `pattern` (`sales_*.csv`; `*` and `?`, no case; empty = every file) or one `sourcePath`, `format`, `formatConfig` (as `file-upload`), `fileColumn` (default `source_file`). The services: their action's own report inputs (`spreadsheet`, `sheet`, `headerRow`; `dataset`, `measures`, `groupBy`, `timeGrain` or `shopifyql`; `adAccountIds`, `level`, `fields`, …). |
| `columns` | `[{ from, to }]`. Only listed columns are written, renamed; omitted = every column as it is. |
| `otherColumns` | `drop` (default) or `keep`: columns the mapping does not name are kept under their own names, and a column the target table lacks is **added** (upload `addColumns`) — for columns made from values, like a pivot's months across, where next month's column is not in today's mapping. A database source with `keep` reads every column and maps in JS. |
| `targetDbType`, `targetConnection`, `targetTable` | The target, any driver (Postgres, MySQL, SQL Server, a DuckDB file). |
| `writeMode`, `primaryKeys`, `staged`, `replaceFrom` | As `db-move`. |
| `window` | One window. The services read the days in `{ from, to }` (`to` not included); a database filters by `{ column, from, to }`. A job decides which window each run takes. |
| `maxRows` | The most rows one run may load (`TOO_MANY_ROWS` past it). Not applied to a database source. |
| `timeoutMs`, `movementId`, `batchSize`, `concurrency` | As elsewhere. |

**Files are loaded once each.** A run takes the matching files not loaded into this table before, known by path, size and modified time, and reads them one after another into one load; every row carries its file's path in `fileColumn` (added after the mapping, so a mapping cannot leave it out; a file with its own column of that name is refused, `FILE_COLUMN_TAKEN`). A file that changed is loaded again and **replaces only its own rows**; the rows and the record of loaded files land in one transaction (`replaceFiles`, see [Staged loads](#staged-loads)). Nothing new: the run says so and leaves the target untouched. `writeMode: 'replace'` loads every matching file again and starts the record over. **Upsert is refused for files** (`FILES_NO_UPSERT`): replacing a changed file's rows is already how they stay current. The result lists the `files` it loaded.

**Changing the rows on the way** — `system.changeRows(rows)`. A host can change a movement's rows after they are read and before they are mapped and written: BI hands in its report designer's engine (formulas, filters, group and total, the pivot, sort). It is a function the HOST passes in `system`, never part of `input` — input is what a person saved, and a function is code. It takes the rows as an async iterable and gives rows back (an array or an iterable); anything else fails the run (`CHANGE_GAVE_NO_ROWS`) before a row is written. On every source the order is **read → change → `columns` mapping → write**, so the mapping names the *changed* columns — a total the change makes is renamed or left out like any other column.
- A **database** source with a change reads every source column (the change may need one the mapping leaves out), maps after the change, and lets the values decide the column types (they are the change's columns, not the table's). The window still filters at the source.
- **Files** are changed one file at a time, so each file still replaces only its own rows; the file column is added after.
- `maxRows` caps the rows **read**, before the change, so a change that holds every row (a group, a sort) never holds more than that.

A `database` source goes to `db-move` unchanged, so its SQL, declared column types and logs are exactly `db-move`'s. Every other kind reads through the **same `read()` its own step uses** (`file-upload`, `google-sheets`, `shopify-analytics` and `meta-ads` each export `read(input, system)`), so a step and a movement never read one source two ways.

**Samples and forms** — `require('@xeplr/actions').sources`:
- `kinds()` → `[{ kind, label, connection }]` (`connection`: `'database'`, `'api'` or `null`);
- `readerFor(kind)` → `{ kind, label, connection, inputs, read }`, `inputs` being the kind's own settings (no connection, target or limits) — what a form asks for;
- `sample(kind, input, system, n)` → `{ columns, rows }`: the first `n` rows and their columns in first-seen order, then the read is stopped (its own signal is set and the iterator closed, so a service asks for no further page). `input` = the source settings plus `connection`. A database is sampled with a `LIMIT`ed query instead (`SAMPLE_BY_QUERY`).
- `parts(kind, input, system)` → the parts a source holds, each readable on its own, or `null` for a kind without parts: an **Excel file's sheets** (`files` with `format: 'excel'`; a folder's first matching file; a remote file is copied to scratch and the copy deleted) and a **Google Sheet's tabs** (`google-sheets`, which also exports `tabs(input, system)`). What a screen offers to pick from, or to make one table of each; read one with `formatConfig.sheet` / `sheet`.
- `syncKinds(kind)` → the **kinds of data a service's sync offers to tick**, each one table: `[{ key, label, group, table, settings, dateColumn, description? }]`, `settings` being that kind's own source settings (a copy each call). `[]` for a kind with no fixed list (database, files, a sheet).
  - `shopify` — **30 kinds**, one ShopifyQL dataset each (sales, sessions, customers, inventory, payments, campaign sales, …), by day, with **every measure the dataset has** (Shopify's schema reference, API 2026-10, checked against a real store: deprecated, list-valued and rolling-90-day measures left out). Tables `shopify_<dataset>`, date column `day`.
  - `meta-ads` — **9 kinds**: ad results by day at the ad (`meta_ads_daily`), the same split by age and gender, country, platform and placement, device; **actions** (`meta_ads_actions`, a row per ad, day and action); and the account's **campaigns**, **ad sets** and **ads** (`meta_campaigns`, `meta_adsets`, `meta_ads`; no date column — read whole).
  - `google-analytics` — **11 kinds**, all by day: traffic (`ga_traffic`), by channel, by source and medium, by campaign, landing pages, pages, devices, countries and cities, events, ecommerce (purchases, revenue, add-to-carts, checkouts, buyers) and products (`ga_items`). Each within Google's limits (10 metrics, 9 dimensions); date column `date`.

### db-procedure

| dbType | statement |
|---|---|
| `mssql` | `EXEC name @param = …` |
| `mysql` | `CALL name(?, ?)` — positional; names are ignored (and logged as such) |
| `postgres` | `SELECT * FROM fn(param => …)` when `returnsRows` (default `true`), `CALL proc(param => …)` when `false` |

`params` is `[{ name, value }]` or bare values; values are always bound. `''` becomes `null`, integer- and decimal-looking strings become numbers, and an object value is an error naming the parameter. A schema-qualified name (`dbo.usp_x`) is quoted per part. `window: { from, to, fromParam, toParam }` appends the two bounds as parameters after `params` (null edges passed as `NULL`); a window without `fromParam`/`toParam` is refused. From a job, the usual way to pass dates is as ordinary parameters bound to the run's window, `{ "name": "startDate", "value": "{window.from}" }` (`@xeplr/jobs` fills them in); `params` carries `control: 'parameters'` and `window` is `hidden`, so a form shows rows instead of JSON. `maxRows` fails the run when more rows come back. If `system.log` is supplied it gets the statement, parameter count and window bounds — not the other parameter values.

### Email

`useCustomConnection` (default `false`) decides where the mailbox comes from:

| | inbound (`email-read`, `-move`, `-delete`, `-download-*`) | outbound (`email-send`) |
|---|---|---|
| `false` | IMAP from environment variables (below) | `@xeplr/utils` `sendEmail` — the install's configured sender. Accepts only `to`, `subject`, `html`, `cc`, `attachments`; `text`, `bcc`, `from` or `replyTo` are **refused**, and `html` is required. |
| `true` | `connection: { host, port, secure, user, password, tls? }` | `connection: { host, port, secure, user, password, from, replyTo, envelopeFrom, tls? }` via `nodemailer`. Returns `{ sent, messageId, accepted, rejected, response }`. A fresh transport per send. |

`email-send`: `to` / `cc` / `bcc` accept a bare string. `templateName` + `templateVars` render a stored template via `@xeplr/email` (the host must have called its `initTemplates()`), replacing any subject, html and text on the step. The template is the run's company's own (context), else the product's. With `@xeplr/email` 1.1, each recipient's copy comes from its `messagesFor`: **`track`** (a designed template only) counts opens and clicks — an email designed with "Track opens and clicks" on (on for a new email, `@xeplr/email` 1.9) is counted whatever the step says; tick it for one designed with it off, a design carrying `{{unsubscribeLink}}` is marketing (unsubscribed people skipped, one-click unsubscribe headers), and **`resumeKey`** + **`waitFor`** (`click`, the default, or `open`) wake the run. A step that waits for the reply needs nothing typed: the workflow hands it its own key (`system.resumeKey`), which the mail carries; a `resumeKey` given on the step still wins. That is what an Answer button's Send wakes. **Who this is** (`who`, e.g. `{item.custId}`) and the campaign step that sent it are kept on each copy: `sendKey` = `<campaignRunId>_<stepKey>` (the run at the top of a "Go one by one", so every customer's copy is under one key), also handed on as `output.sendKey`. **If it takes longer than** (`tooLongAmount` + `tooLongUnit`: minutes, hours, days) — only on a step that waits for the reply, refused otherwise: the step hands on `output.tooLongAt`, so the workflow takes its "Took too long" arrow then (`@xeplr/workflow-engine` 5.12+), and each copy expires at that time, a later click showing "This link has expired" (`@xeplr/email` 1.8+). Blank: it waits as long as it takes.

**`email-results`** (Email results) — who did what with an email a step of this flow sent: pick the step (`step`, `pickSteps`), and it returns one row per copy, in this company: `rows: [{ who, email, sentAt, opened, openedAt, clicked, clickedAt, answer, comment, unsubscribed }]` with `count`, `opened`, `clicked`, `answered`. People only — scanners and Apple Mail's own opens are not counted. Needs `@xeplr/email` 1.7+. A Condition splits the rows, or Write to a database sets your own table's flags. The output adds `copies: [{ to, code }]` and `skipped`. Headers come only from `@xeplr/email`, never from a step input. The install's sender carries the text part and headers from `@xeplr/utils` 2.2; an older one refuses a mail that needs headers rather than dropping them. Attachments are nodemailer descriptors, so `saved[]` from `email-download-attachments` can be passed straight in; through the install's sender each is handed over by its file path (one with only `content` is refused, naming it). **A designed email's Table of rows set to attach the rest** (`@xeplr/email` 1.2 `messagesFor` `files`): each list is written as Excel or CSV (`formats/writers`) in the company's scratch folder, attached beside the step's own attachments, and the folder removed once sent.

Message ids are IMAP UIDs **scoped to `folder`**, and a move changes the id — download and delete before moving.

## Backups: `db-dump`, `folder-archive` and `s3-upload`

(Also `drive-upload`: the same send-away step for a Google Workspace shared drive.)

A backup is two steps: make one file — a database's dump, or a folder's archive — then send the file away.

```js
var dumped = await runAction({ name: 'db-dump', input: {
  dbType: 'postgres', connectionInfoId: 'main-server',   // the server's login, resolved by the host
  database: 'shop'
} })
// → { filePath: '<tenant>/backups/shop-2026-11-13T02-00-05.dump', fileName, bytes, sha256, dbType, database, durationMs }

await runAction({ name: 's3-upload', input: {
  connectionInfoId: 'backup-bucket',                      // { bucket, region, accessKeyId, secretAccessKey, prefix? }
  filePath: dumped.output.filePath, deleteAfter: true
} })
// → { bucket, key: 'backups/shop-2026-11-13T02-00-05.dump', bytes, etag, versionId, deleted: true }
```

**db-dump**

| input | |
|---|---|
| `dbType` | `postgres` or `mysql`. `mssql` is refused: not supported yet. |
| `connection` | The server's login `{ host, port, user, password }`. |
| `database` | Required: which database on that server. |
| `folder` | In the tenant's folder; default `backups`. |
| `fileName` | Default `<database>-<UTC time>.dump` (Postgres) or `.sql.gz` (MySQL). A name, not a path. |

- **Postgres:** `pg_dump -Fc --no-owner --no-acl` — the custom format, already compressed, restored with `pg_restore`. `pg_dump` must be **at least the server's version** (it refuses an older one, and the step says so).
- **MySQL / MariaDB:** `mysqldump --single-transaction --quick --routines --triggers --events --databases <db>`, gzipped as it is written.
- **No shell, ever.** The program is run with an argument list built here; the password goes in its environment (`PGPASSWORD`, `MYSQL_PWD`), never on the command line where `ps` shows it. A database, host or user starting with `-` is refused (it would be read as an option).
- **Written under `<name>.partial`, renamed only when the program ends cleanly.** A failure removes it — after the file has closed, so one that comes before the file has even opened leaves nothing either — and fails the step with the end of what the program said, the password taken out. A program that is not installed is named ("pg_dump is not installed on this server").
- `system.signal` stops it (the program is killed); `system.onProgress({ bytes })` every second.

**folder-archive**

| input | |
|---|---|
| `folder` | A folder in the tenant's own folder, checked like every file step's (outside, `../`, a link pointing out: refused). Blank or `.`: all of it. |
| `exclude` | Patterns left out, comma separated (`node_modules, *.log`) — tar's `--exclude`. One starting with `-` is refused. |
| `fileName` | Default `<folder>-<UTC time>.tar.gz` (`all-…` for the whole folder), in the tenant's `backups/`. A name, not a path. |

→ `{ filePath, fileName, bytes, sha256, folder, warning }`

- **An app backs up only its own files.** The folder is inside the tenant's folder like every file step's, so an app (or the monitor) embedding this can never archive anything else on the server.
- **Never its own `backups/` and `tmp/`:** the whole folder is archived entry by entry without them, and naming either (or a folder in them) is refused — a backup must not hold the backups before it.
- `tar -czf` with an argument list, no shell; written as `<name>.partial`, renamed when tar ends. Exit 1 — GNU tar's "a file changed while it was read", the archive still whole — succeeds with `warning`; anything else removes the file and fails with the end of what tar said. `system.signal` kills tar.

**s3-upload**

| input | |
|---|---|
| `connection` | `{ bucket, region, accessKeyId, secretAccessKey, prefix?, sessionToken?, endpoint?, forcePathStyle? }`. Without `accessKeyId` the SDK's own chain is used (an EC2 role). `endpoint` for an S3-compatible store. |
| `filePath` | The file, in the tenant's folder. |
| `key` | Default `<prefix>/<file name>`. |
| `deleteAfter` | `true`: the local file is deleted once it is uploaded. |
| `contentType` | Default `application/octet-stream`. |

- **Streamed in 16 MB parts** (`@aws-sdk/lib-storage`), so any size needs little memory. Every part carries a **SHA-256 checksum** — required by a bucket with Object Lock, and checked by S3.
- **It only writes.** No list, get or head of the bucket, so the key it uses needs `s3:PutObject` and `s3:AbortMultipartUpload` (a failed upload is aborted) on the prefix, and nothing else:

  ```json
  { "Effect": "Allow", "Action": ["s3:PutObject", "s3:AbortMultipartUpload"], "Resource": "arn:aws:s3:::<bucket>/backups/*" }
  ```
- Peers, optional: `@aws-sdk/client-s3` and `@aws-sdk/lib-storage` (`^3`). Missing → the step says to install them.

**drive-upload**

| input | |
|---|---|
| `connection` | `{ key, folder }` — `key` the JSON key file Google gives a service account (text or object), `folder` a folder's link (`https://drive.google.com/drive/folders/…`) or id. `endpoint` only for a stand-in. |
| `filePath` | The file, in the tenant's folder. |
| `name` | The file's name in Drive. Default: its own name. Slashes become `_`. |
| `deleteAfter` | `true`: the local file is deleted once it is uploaded. |
| `contentType` | Default `application/octet-stream`. |

→ `{ id, name, folder, bytes, webViewLink, deleted }`

- **A shared drive only.** A service account has no storage of its own, so a folder in someone's My Drive refuses it (`NOT_SHARED_DRIVE`, said in words). Setting up: Google Cloud → IAM → Service accounts → Keys → Add key → JSON, and turn on the Google Drive API for that project; then add the account's address to the shared drive as **Content manager**.
- **Sign-in is `signIn.js`'s `jwt`** (scope `…/auth/drive`), the same as the Google Sheets reader: the token is kept until it runs out, sealed in Redis when `XEPLR_RUNS_STORE=redis`.
- **Resumable, in 8 MB pieces** (Google wants multiples of 256 KiB), one piece in memory. A dropped connection or a 5xx waits (1 s, 2 s, 4 s…, five times), asks Google where it got to (`Content-Range: bytes */<size>`) and goes on from there — never a byte twice. `system.signal` stops it; `system.onProgress({ bytes })` after each piece.
- **`checkFolder(connection)`** (exported on the action) signs in and opens the folder without writing: a host's connection type calls it from its **Test** button. It says whether the folder is in a shared drive and may take files.
- No peers: Node's `fetch` and `crypto`.

### drive-upload-link: straight into a Drive folder

The server opens Google's resumable upload with the saved connection's sign-in and hands out only its address; the file goes from the browser (or whoever holds the address) to Drive and never through the server.

| input | |
|---|---|
| `connection` | Either Drive connection: `{ key, folder }` (a service account and a shared-drive folder, as `drive-upload`) or `{ clientId, clientSecret, refreshToken, folder?, folderName? }` (Sign in with Google, as `drive-personal-upload`). Told apart by what it holds. |
| `name` | The file's name in Drive. Required. Slashes become `_`. |
| `contentType` | What the sender sends. Default `application/octet-stream`. |
| `origin` | The address of the page that will send it, e.g. `https://app.example.com`. **Needed when a browser sends**: Google answers that page's CORS only for a session opened with it. Without it the file still arrives, but the browser cannot read Google's answer and believes it failed. |
| `bytes` | Only a file of exactly this size is taken. Default: any size. |

→ `{ name, folder, method: 'PUT', url, headers, bytes, expiresAt }` — send the file with `fetch(url, { method, headers, body })`; Google answers `200` with the file's `id`, `name` and `webViewLink`.

- **The address is the permission, for one file only.** It cannot list, read or delete anything in the Drive. Google keeps it **a week** (its rule; it cannot be made shorter). Once the file is complete, the same address only answers with that file and changes nothing.
- **The folder, the sign-in and every refusal are the upload's own**: the link is opened by `drive-upload`'s / `drive-personal-upload`'s exported `openSession(connection, { name, contentType, bytes, origin })`, which their own uploads use too.
- **After the upload:** `fileNamed(connection, name)` (exported on the action) finds the newest file of that name in the connection's folder → `{ id, name, bytes, webViewLink }` or `null`, so the server records what Google has, not what the browser says. (`findFile` on either Drive action, the same.)
- No peers: Node's `fetch`.

`test/backup/` checks all four (`drive-upload` against a Google stand-in: the signed sign-in, pieces, a failed piece resumed, every refusal): `folder-archive` with a real `tar` (patterns left out, `backups/` and `tmp/` never in it, outside paths and links refused); the dump programs with a stand-in on `PATH` (arguments, password only in the environment, a failure leaving no file), a real `pg_dump` restored with `pg_restore --list` when Postgres is here, and the upload against an S3 stand-in (one PUT, then parts, a SHA-256 checksum, never a read).

## Signed S3 links: straight to and from the bucket

The server signs; the file goes from the browser (or whoever holds the link) to the bucket and never through the server. `require('@xeplr/actions').s3` (`lib/s3/presign.js`):

```js
var s3 = require('@xeplr/actions').s3;
// The browser says what it will send; the HOST decides where it may go.
var up = await s3.start(connection, { name: file.name, folder: companyId, bytes: file.size, contentType: file.type }, { maxBytes: 2 * 1024 ** 3 });
// → { ticket, key, bytes, multipart, partSize, parts, links: [{ partNumber, method: 'PUT', url, headers, bytes }], linksExpireAt, expiresAt }
await s3.links(connection, up.ticket, [101, 102]);          // more / fresh part links (100 a call)
await s3.finish(connection, up.ticket, [{ partNumber, etag }], { check: true });   // → { bucket, key, bytes, etag, versionId }
await s3.cancel(connection, up.ticket);                     // a big upload stopped, its parts dropped
await s3.uploadLink(connection, { name: 'prices.csv', contentType: 'text/csv' }, { expiresIn: 86400 });
await s3.downloadLink(connection, { key: up.key, fileName: 'Sales.xlsx' });
```

- **Small or big.** Up to 64 MB (`singleUpTo`) one PUT; above, a multipart upload in 16 MB parts (`partSize`, 5 MB–5 GB), grown in whole MB when 10,000 parts would not hold the file; 5 TiB at most. Parts go in any order, several at once.
- **Signed for size and type.** Every link signs `Content-Length` (and the single PUT `Content-Type`), so S3 refuses a body of any other size or type: a ticket for 10 MB cannot carry 5 GB, and `maxBytes` holds. The SDK's default checksum of an empty body is turned off for links (`lib/s3/client.js`), or every real file would be refused.
- **The ticket** carries the upload's facts (bucket, key, upload id, size, part size, type, expiry), signed with a key made from the connection's secret (or `ticketSecret`), so `links`/`finish`/`cancel` need no table and the browser cannot point them at another key, size or upload (`BAD_TICKET`). A ticket lasts 24 hours (`ticketSeconds`), a link 15 minutes (`linkSeconds`); both at most 7 days, SigV4's ceiling (`BAD_EXPIRY`). `cancel` works after a ticket expires.
- **Keys stay in the connection's folder.** `name` is made safe (`fileNames.safeName`: no `/`, no `..`), `folder` part by part; a whole `key` must be inside `prefix` (`KEY_OUTSIDE_PREFIX`) and plain (`BAD_KEY`).
- **`finish` of a small file** has nothing to complete and trusts the caller, unless `{ check: true }` — then a HEAD must find the object at its size (`NOT_UPLOADED`; the key then needs `s3:GetObject`).
- **The bucket's CORS** must let the app's origin PUT and must expose `ETag` (each part's ETag is needed to finish):

  ```json
  [{ "AllowedOrigins": ["https://bi.example.com"], "AllowedMethods": ["PUT", "GET"], "AllowedHeaders": ["content-type"], "ExposeHeaders": ["ETag"], "MaxAgeSeconds": 3600 }]
  ```
- **The key's permissions:** `s3:PutObject` and `s3:AbortMultipartUpload` on the prefix (as `s3-upload`), plus `s3:GetObject` for download links or `check`.
- **A link is a permission.** Whoever holds it may write (or read) that one key until it expires; a workflow's step output keeps it in the run's record. Give the shortest life that works.
- Peers, optional: `@aws-sdk/client-s3` and `@aws-sdk/s3-request-presigner` (`^3`). Missing → the step says to install them. Codes: `NO_BUCKET`, `NO_REGION`, `NO_NAME`, `BAD_KEY`, `KEY_OUTSIDE_PREFIX`, `BAD_SIZE`, `BAD_PART_SIZE`, `BAD_CONTENT_TYPE`, `BAD_EXPIRY`, `TOO_BIG`, `BAD_PARTS`, `BAD_TICKET`, `TICKET_EXPIRED`, `NO_TICKET_SECRET`, `NOT_UPLOADED`, `MISSING_DEPENDENCY`.

## video-compress: a recording made smaller before it is stored

A browser's `MediaRecorder` writes 2–3 Mbit/s whatever the camera sees — about 1 GB an hour. Run `video-compress` before `s3-upload` / `drive-upload` and store the smaller copy:

```js
var small = await runAction(builtins.videoCompress, { filePath: rec, deleteSource: true });
await runAction(builtins.s3Upload, { connection, filePath: small.output.filePath, contentType: small.output.contentType });
```

| input | |
|---|---|
| `filePath` | The video, in the tenant's folder (anything ffmpeg reads: WebM, MP4, MOV…). |
| `quality` | `small` (480 lines, ≤ 350 kbit/s), **`balanced`** (720 lines, ≤ 700 kbit/s — a face and words clear), `clear` (720 lines, 30 fps, ≤ 1500 kbit/s). |
| `format` | **`mp4`** (H.264 + AAC, the index at the front: plays in every browser and phone, fast to make) or `webm` (VP9 + Opus: smaller still, several times slower). |
| `output` | Where the copy goes, in the tenant's folder. Default: beside the source with the format's extension (`.small.mp4` when that is the source's own name). |
| `deleteSource` | `true`: the original is deleted once the smaller copy is complete. |
| fine tuning | `maxHeight`, `crf`, `fps`, `maxKbps`, `audioKbps`, `denoise` (default on), `preset` (mp4; default `veryfast`), `threads` (default 2), `timeoutMs` (default 2 hours). |

→ `{ filePath, contentType, compressed, bytesBefore, bytesAfter, ratio, seconds, sourceDeleted }`

- **What it costs is bounded.** Constant quality (CRF) spends what a picture needs; `maxKbps` is a ceiling over it, so a grainy camera in a dim room cannot make a big file. Measured on one minute of 720p at 2.5 Mbit/s: a still picture with webcam grain → `balanced` ≈ 110 kbit/s (≈ 50 MB an hour, 42× smaller); a picture moving all over → at the ceiling, ≈ 780 kbit/s with sound (≈ 350 MB an hour, 3–4× smaller). A person talking lies between. Picture and sound only: no subtitles, no other streams; the sound mono.
- **A video, or nothing.** The source must have a picture: bytes ffmpeg cannot read as a video fail (`NOT_A_VIDEO`; other ffmpeg failures `FFMPEG_FAILED`, in words with file names, never server paths) and the source is left as it was — never replaced by a "copy" of nothing.
- **Never bigger.** When the copy is not smaller (an already small recording), it is thrown away and the original kept: `compressed: false`, `filePath` the original's, nothing deleted.
- **A whole copy or none.** It is written as `<output>.part.<ext>` and renamed when ffmpeg has finished; a failure or a stop leaves no file behind. `system.signal` kills ffmpeg, and so does `timeoutMs` running out (default 2 hours; the runner's own timeout only stops waiting); `system.onProgress({ seconds })` as it goes.
- **Time and CPU.** About 5–8× faster than real time on 2 threads (`balanced`, mp4): a 30-minute interview in 4–6 minutes. `threads` keeps one video from taking the whole server; run several one after another, not side by side.
- **Safe with any upload.** ffmpeg is started without a shell, its arguments a list, and reads local files only (`-protocol_whitelist file`), so a crafted file cannot make it fetch anything.
- **ffmpeg:** `system.ffmpegPath`, else the optional peer **`ffmpeg-static`** (an npm package that downloads a ready-made binary at install, ~80 MB; GPL — fine on your own server, mind it if you ship one), else `ffmpeg` on the `PATH`. None → `MISSING_DEPENDENCY`, said in words.

`test/backup/video-compress.test.js` runs a real ffmpeg (skipped without one): a browser-like WebM (VP9 + Opus, 720p, 2.5 Mbit/s, grain on every frame) comes out ≥ 3× smaller as H.264 at 720 lines, ffprobe reads it back whole; `small` smaller than `balanced`, a short picture not enlarged, WebM, a small recording kept, a stop, every refusal.

## Data operation

The step between steps. A fetch returns everything a table holds; an email
wants four columns, the active rows, sorted, and sometimes rendered. Without
this, each of those is a module somebody writes and maintains — and the third
is written differently from the first two.

```js
await runAction({ name: 'data-operation', input: {
  from: rows,                                   // a list; one object is one row
  where: 'status = "active" and [due] <= today()',
  columns: ['name', { name: 'late', label: 'Days late', formula: 'datediff([due], today())' },
            { name: 'id', hidden: true }],
  sort: '-late',
  format: true, title: 'Overdue'
} })
// → { rows, count, columns, html, text }
```

**Rows and a rendering, both.** `rows` and `count` are always there; `html`
and `text` only when `format` is on, because building a table for ten
thousand rows nobody renders is work done and stored on every run. Neither is
privileged — the next step binds whichever it wants.

**`columns` says the order and the headings** (`[{ key, header }]`, the visible ones), in `export-table`'s column shape, so a workflow writes `document: { columns: "{steps.overdue.output.columns}" }`. Why: a step's output is stored as JSONB, which reorders a row's keys (shortest first), so the next step cannot read the column order off a row. A file exported without it came out as `late, amount, invoice, customer`.

**`count` is the point of the step as often as `rows` is**: it is what lets
the step after it branch on *nothing to report* instead of sending an empty
email.

**Formulas are `@xeplr/expression-handler`** — the engine running BI's report
formulas and workflow's conditions, with the same functions. `where` and a
computed column are the same language.

**What "today" means comes from the run's context**, not from the action:
`system.formula` carries `today` and `fiscalYearStart`, so a workspace that
reckons days elsewhere and a run replayed from history agree on what
`ytd()` filtered. The action never calls `new Date()`.

> `today()` and `yesterday()` are **not yet functions of
> `@xeplr/expression-handler`**: a formula using them is refused, naming the
> function. The example above shows where they will go.

**It is called like every other action**: `execute({ input, system })`.
Before 1.4.2 it took `(input, context)`, so through `runAction` (and so in
every workflow step) `from` was undefined and the step returned no rows.

**Only visible columns are rendered.** A column kept for the next step but
marked `hidden` stays in `rows` and never reaches the table — an id the flow
needs is not a column a person wants printed.

**A ragged row does not fail the step.** A column missing from one row reads
as nothing (`missing: 'null'`), because one bad row out of nine hundred
should not take the other eight hundred and ninety-nine with it.

**No aggregation.** `group by status, count` changes what a row *is*; that is
a different shape and, when it is wanted, a different step.

## Saved connections: an id in the definition, the login only in the call

A job or a workflow step stores `connectionInfoId`, never a password. `resolveConnections(inputs, resolver, who?)` swaps each id for the login just before the action runs, in a **new** object, so what the run records still holds only the id. `@xeplr/jobs` and `@xeplr/workflow-engine` both use it.

| field in the definition | filled for the action |
|---|---|
| `connectionInfoId` | `connection` (and `dbType`, when the resolver says) |
| `sourceConnectionInfoId` / `targetConnectionInfoId` | `sourceConnection` / `targetConnection` (and `…DbType`) |

- **`resolver(id, { field, inputs })`** is the host's: a login, or `{ dbType, connection }`. It sees all the inputs, for a companion id such as BI's `dbInfoId`.
- **An id that resolves to nothing is refused** (`CONNECTION_NOT_FOUND`), never replaced by a literal `connection`. An id with no resolver configured: `NO_CONNECTION_RESOLVER`.
- **A list of items, each with its own connection** (`slack-send`'s `lines`): ids inside the items of a top-level list are resolved the same way, one level down. A refusal names the item (`slackConnectionInfoId, lines 2`).

## Slack: `slack-send`

The message comes **whole**: `message` is the design the Slack designer made
(`@xeplr/ui-factory`'s document, `kind: 'xeplr-slack'`) — nothing is looked
up by id. It is checked (`validateSlack`) and filled with `data` by the
designer's own `fillSlack`, so what was previewed is what Slack gets; values
never become Slack markup.

```js
{ name: 'slack-send', input: {
  slackConnectionInfoId: 'shipping-bot',      // Settings → Connections: a bot or a webhook
  channel: 'C0123',                           // a bot only; a webhook posts to its own channel
  message: design,                            // from the Slack designer
  data: '{trigger.body}',                     // fills {{fields}}
  when: [{ field: 'current_status', op: 'eq', value: 'Delivered' }]
} }
```

- **Several lines** — `lines: [{ label, message, slackConnectionInfoId, channel, when }]` — post each its own way with the same `data`; the number of lines is the caller's, so one step serves any of them. A line that fails does not stop the others.
- **It fails when any line failed** (`SLACK_PARTLY_SENT`, or `SLACK_NOT_SENT` when none was), naming each, and the run keeps `{ sent, skipped, failed, lines }` all the same — a failed action's `err.output` is kept by `runAction`.
- **Only when** ops: `eq`, `neq`, `contains`, `notContains`, `startsWith`, `gt`, `lt`, `notEmpty`, `isEmpty` (`slackWhen`).
- Slack's "slow down" is waited out and a failed connection tried again (`@xeplr/utils` `slack`); `system.signal` stops the post and any wait; each post has 60 s.

## Notify: a design, by any sender

`notify` posts a **design** (`@xeplr/ui-factory` 1.29+: a text design
`xeplr-text`, or a Slack design `xeplr-slack`) filled with `data`, by the
**sender** each line names. Senders are **plugins**: functions registered by
name, so a new way to send (a text message, a chat app) is one
`registerSender` call, not a new step.

```js
var { register, registerSender, builtins } = require('@xeplr/actions');
register(builtins.notify);
register(builtins.notifySlack);          // the `slack` sender
register(builtins.notifyEmail);          // the `email` sender
register(builtins.notifyApi);            // the `api` sender
register(builtins.notifyWhatsapp);       // the `whatsapp` sender
register(builtins.notifyAction);         // the `action` sender
register(builtins.notifyDatabase);       // the `database` sender

{ name: 'notify', input: {
  data: '{trigger.body}',
  lines: [
    { label: 'Shipping', design: textDesign, sender: 'slack',
      connectionInfoId: 'shipping-bot', channel: 'C0123',          // the slack sender's own fields
      when: [{ field: 'current_status', op: 'eq', value: 'DELIVERED' }] },
    { label: 'Customer', design: textDesign, sender: 'email',
      to: '{{customer.email}}, ops@acme.com', subject: 'Order {{order_id}} is {{status}}' },
    { label: 'Orders system', sender: 'api',                          // no design: the call as received
      connectionInfoId: 'orders-api', method: 'POST', path: '/orders/{{order_id}}/events' },
    { label: 'WhatsApp the customer', sender: 'whatsapp', connectionInfoId: 'shop-whatsapp',
      to: '{{customer.phone}}', templateName: 'order_update', templateLanguage: 'en',
      templateValues: ['{{customer.name}}', '{{order_id}}'] }
  ]
} }
```

**Several lines = one call, several actions**: each line runs on its own
(its own "only when", its own sender), in order.

- **A line**: `design` (handed over whole, never looked up), `sender`, `when`
  (only-when rules, as `slack-send`'s) and the sender's own fields. A
  `connectionInfoId` in a line is resolved by the host into `connection`,
  like any step's, and never kept in the run.
- **The ids the call's address carried** (2.27): the step's `mt`,
  `{ mtId1, …, mtId4 }` (a hook's `{trigger.mt}`, workflow-engine 5.7), sit
  beside the call's own values as `mtId1`…`mtId4` — in a design
  (`{{mtId1}}`), an only-when rule, an email's `to`/`subject`, an API
  line's `path`, a WhatsApp value, a database column (`from: 'mtId1'`). The
  address wins over a field of the same name in the call. One app serving many
  apps, companies or channels says in the address which one a call is for.
  They are values, not tenancy. The api sender still posts the call **as
  received**, nothing of the address added.
- **Filling** is the designers' own code: `fillText` (plain words, values as
  they are) or `fillSlack`. A sender is handed `{ message, design, data,
  values, mt, line, signal, log }` — `message` is `{ text }` for a text
  design, `data` the call as received, `values` the call with the address's
  ids beside it (what to fill from), `mt` the ids alone — and only after
  "only when" held, the sender exists and it posts that kind of design. An
  `event: 'call'` action gets `{ data, mt, line, signal, log }`.
- **The `slack` sender** posts a text design's words with `&`, `<` and `>`
  escaped (a value `<!channel>` pings nobody), a Slack design as `slack-send`
  does; a bot into `channel`, a webhook into its own. One copy of the posting
  code (`lib/notify/slackPost.js`) for both.
- **The `email` sender** sends a text design through the install's own mail
  service (`@xeplr/utils` `sendEmail`, the `SMTP_*` settings the app already
  has for sign-in mails) — no mailbox per line. `to`: addresses separated by
  commas or semicolons, each may be a `{{value}}` (`{{customer.email}}`);
  checked and each sent once, at most 50. `subject`: words with `{{values}}`,
  kept on one line. The body goes as plain text and as HTML (escaped; a blank
  line starts a paragraph), so a value never becomes markup. Refusals:
  `EMAIL_BAD_ADDRESS` (naming it), `EMAIL_NO_RECIPIENT` / `EMAIL_NO_SUBJECT`
  (said when a `{{value}}` was blank in this call), `EMAIL_TOO_MANY`.
- **The `api` sender** calls another system through a saved API connection
  (`connectionInfoId`, `optionsFrom: 'apis'`) by `lib/apiCall.js` — its
  sign-in, a 401 renewing the token once, retries on 429/5xx, the stop switch;
  30 s per call. `method` POST (default), PUT or PATCH; `path` after the
  connection's address, `{{values}}` in it encoded (`/orders/{{order_id}}`);
  a whole address is refused. `send`: `received` (default — the call's data
  exactly as it came; **no design needed**), `message` (`{ text }`, the
  design's words) or `both` (`{ text, data }`). An answer that is not 2xx
  fails the line naming the status and the start of the answer (`HTTP_422`).
  The line's output says `channel` (`POST /v1/orders/A%2F42/events`) and
  `status`.
- **The `whatsapp` sender** sends through Meta's WhatsApp Cloud API from the
  business number of a saved WhatsApp connection (`connectionInfoId`; the host
  resolves it to `{ baseUrl: 'https://graph.facebook.com/v<version>', auth: {
  type: 'bearer', token }, phoneNumberId }`), by `lib/apiCall.js`, 30 s per
  call. `to`: numbers with the country code, separated by commas, each may be
  a `{{value}}`; `+91 98765-43210` and `0091…` are both `919876543210`; each
  once, at most 50, one call per number. `sendAs`: `template` (default — a
  template approved in WhatsApp Manager: `templateName`, `templateLanguage`
  (default `en`), `templateValues` = the words for its `{{1}}`, `{{2}}` … in
  order, each with `{{values}}`; **no design needed**) or `text` (the text
  design's words; WhatsApp delivers these only within 24 hours of the person's
  last message to the business). **Never tried again**: a call that timed out
  may have been delivered, and a second try would send it twice; a failure
  after some numbers were sent names them (`Already sent to …`). The line's
  output keeps `messages: [{ to, id }]` (Meta's `wamid` ids). Refusals, in
  Meta's words plus what to do: `WHATSAPP_NO_CONNECTION`,
  `WHATSAPP_NO_RECIPIENT`, `WHATSAPP_BAD_NUMBER`, `WHATSAPP_TOO_MANY`,
  `WHATSAPP_NO_TEMPLATE`, `WHATSAPP_EMPTY_VALUE`, `WHATSAPP_NO_MESSAGE`,
  `WHATSAPP_TOKEN` (190), `WHATSAPP_PERMISSION` (10/200),
  `WHATSAPP_WINDOW_CLOSED` (131047: send a template), `WHATSAPP_TEMPLATE`
  (132000/132001/132012), `WHATSAPP_UNDELIVERABLE` (131026),
  `WHATSAPP_SLOW_DOWN`, `WHATSAPP_REFUSED`.
- **The `database` sender** writes the call as one row in a table of a
  saved database connection (`connectionInfoId` → the login and `dbType`;
  the database is the connection's own). `table` (`dbo.x` for a schema),
  `each`: `add` (default, a row per call) or `update` (the row whose `key`
  column holds the call's value is updated; none → one is added), `columns:
  [{ column, from }]` — `from` a path in the call (`current_status`,
  `scans.0.where`; a list or object is written as JSON), `$received` (the
  time the call came) or `$newId` (a new unique id for a text key the table
  does not make itself — e.g. an id an app's own code usually makes. It is
  `@xeplr/utils` `generateId()`, 24 characters, so it fits a Prisma-made
  `varchar(25)` id; before 2.26 it was a 36-character UUID, which such a
  column refused. Written only when the row is ADDED, never on an update;
  refused on a number column (give it an identity instead), on a column
  shorter than 24 (`DB_NEW_ID_SHORT`) and as the update key); a value not in
  the call is written as null. **Words instead of one value** (2.28):
  `{ column, value }` — words that may hold `{{values}}`, as a design's:
  `{{first_name}} {{last_name}}` (joined), `CheckOutDrop` (fixed),
  `cust-{{$newId}}`, `{{mtId1}}`. One `{{value}}` alone is that value as it is
  (a number stays a number); words around it make text, a value not in the
  call read as nothing; nothing at all is null. A new id in the words counts
  as one (only on adding, never the update key).
  **One id for the whole call** (2.29): `{{$newId.<name>}}`, e.g.
  `{{$newId.order}}`, is made once per call and is the same in every line of
  it — the order row's id and each item row's link to it. The next call gets a
  new one. Like `{{$newId}}` it is written only when a row is added; meant for
  rows the same call adds.
  **A row for each item** (2.29): `items: 'lines'` — one row for each item of
  that list in the call, its values as `{{item.sku}}` (`{{item}}` for a list
  of plain values) beside the call's own (`{{order_id}}`). All the rows go in
  ONE statement, so the list is written whole or not at all; at most 1000 rows
  and 2000 values per call (`DB_ITEMS_TOO_MANY`). No list there → no row, said
  so; something else there → `DB_ITEMS_NOT_LIST`; add only (`DB_ITEMS_UPDATE`). A value longer than its column is refused
  before writing, naming the column (`DB_TOO_LONG`) — the database itself
  only says "value too long for type character varying(25)". **The
  table must exist**: its own columns and types decide how each value is
  written (a date as a date), and only the columns listed are written —
  nothing of ours is added to it. Each statement takes the run's stop switch
  and a 15 s limit, both reaching the database; never tried again. The line's
  `output`: `{ action: 'added' | 'updated', table, rows }`. Refusals:
  `DB_NO_CONNECTION`, `DB_NO_TABLE` (none chosen, or not in the database),
  `DB_NO_COLUMN` (names it), `DB_NO_COLUMNS`, `DB_EACH_INVALID`, `DB_NO_KEY`,
  `DB_KEY_BLANK` (the key's value was blank in this call). `rowOf`,
  `mappingOf` and `checkLine` are exported for an app's "try it", and for
  its form `tablesOf({ dbType, connection }, { signal })` (the tables, ours
  like `__xeplr_files` left out; SQL Server's `dbo` ones by name alone) and
  `columnsIn(target, table, { signal })` (`[{ name, type }]` in order, `[]`
  for no such table) — each read stops in the database when `signal` does.
- **The `action` sender** hands the whole call to an action of the app's
  own, registered for calls, and that action decides what to do — which
  database, which table, add or update. The line says only `actionName`.
  An action for calls is registered with `event: 'call'` (and a `label`, what
  a person picks) and is called as `execute({ data, line, signal, log })` —
  `data` is the call exactly as it came; pass `signal` on to every query.
  What it returns is kept on the line as `output`; what it throws fails the
  line (its `code` kept), the other lines still run. `callActions()` →
  `[{ name, label, description }]` for the line's dropdown; a step or a
  screen function is never offered or run (`ACTION_NOT_FOUND`), and no action
  chosen is `ACTION_NOT_CHOSEN`.

  ```js
  register({
    name: 'save-shipment-event', label: 'Save shipment updates', event: 'call',
    execute: async function({ data, signal }) {
      await knex('shipment_events').insert({ awb: data.awb, status: data.current_status }).timeout(10000);
      return { saved: 1 };
    }
  });
  ```
- **A design is optional** only for a sender registered with
  `designOptional: true` (today `api` and `whatsapp`); the step then hands it
  `message: null`.
- **Failing**: a line that fails does not stop the others; the step fails
  naming each (`NOTIFY_PARTLY_SENT` / `NOTIFY_NOT_SENT`) and keeps `{ sent,
  skipped, failed, lines }`. Refusals per line: `SENDER_NOT_FOUND`,
  `NOTIFY_INVALID` (no design, or a kind the sender does not post),
  `TEXT_INVALID`, `CHANNEL_MISSING`. `system.signal` stops it; 60 s per step.

### A sender of your own — `registerSender`

```js
registerSender({
  name: 'sms',                           // a line's `sender`
  label: 'Text message',                 // what a person picks
  kinds: ['xeplr-text'],                 // the designs it posts; others are refused before it is called
  designOptional: false,                 // true: a line may have no design (message is then null)
  inputSchema: [{ name: 'to', type: 'string', description: 'The phone number' }],   // a line's own fields
  send: async function({ message, line, signal }) {
    await gateway.send(line.to, message.text, { signal });   // escape for where it posts
    return { channel: line.to };
  }
});

senders();   // → [{ name, label, kinds, designOptional, inputSchema }] — a line's "Send with" dropdown
```

A sender is kept in the one registry as the action `notify-<name>` with
`event: 'notify'`, so it is listed with the other functions and never offered
as a step.

## Calling an API: `http-request`

```js
await runAction({ name: 'http-request', input: {
  connectionInfoId: 'bank-api',            // resolved by the host to `connection`
  method: 'GET', path: '/statements',
  query: { from: '2026-09-01', to: '2026-09-30' }
} })
// → { status: 200, ok: true, body: { rows: [...] }, headers: { 'content-type': … } }
```

**The connection** (what a saved API connection resolves to, so no key is ever in a workflow):

```js
{ baseUrl: 'https://api.bank.example/v2', headers?: { 'X-Tenant': 'acme' }, auth }
```

| `auth.type` | fields | sends |
|---|---|---|
| `none` | | nothing |
| `apiKey` | `in` (`header` / `query`), `name`, `value` | `X-API-Key: …`, or `?key=…` |
| `bearer` | `token` | `Authorization: Bearer …` |
| `basic` | `username`, `password` | `Authorization: Basic …` |
| `login` | `url` (path or address), `method` (POST), `body`, `bodyType` (`json` / `form`), `tokenPath` (`data.token`), `expiresInPath`, `lastsSeconds`, `refreshUrl` + `refreshTokenPath`, `header`, `prefix` | calls the login first, then `Authorization: Bearer <token>` |
| `oauth2` | `tokenUrl`, `clientId`, `clientSecret`, `scope`, `audience` | client credentials; then `Authorization: Bearer <access_token>` |
| `oauth2` + `grant: 'authorization_code'` | `tokenUrl`, `clientId`, `clientSecret`, `refreshToken` | a person signed in once in the browser ("Sign in with Google"); the host keeps the refresh token and every token is got from it |
| `serviceAccount` | `key` (the key file, as text or an object), `scope`, `subject` (optional, domain-wide delegation), `tokenUrl` (default the key's `token_uri`) | a JWT signed RS256 with the key (Google service accounts), by Node's own `crypto`; then `Authorization: Bearer <access_token>` |

- **A token from `login` or `oauth2` is kept** until it runs out (`expires_in` / `expiresInPath`, a minute early; else `lastsSeconds`; 10 minutes when nothing says). A 401 stops using it and the call is tried once more after signing in again. Where it is kept, and refresh tokens: [Getting a token](#getting-a-token-get-access-token). A `login` connection also takes `bodyType: 'form'`, `lastsSeconds`, `refreshUrl` and `refreshTokenPath`.
- **Retries:** a network failure, 429 or 5xx is tried again (`retries`, 2), waiting `retryAfterMs` (1 s) and doubling, or what `Retry-After` says. A 4xx other than 401 / 429 is not retried.
- **A status that is not 2xx fails the step** with `HTTP_<status>` and the start of the answer. `failOnError: false`: it succeeds, so the arrows can branch on `output.status`.
- **A saved connection signs in to its own address only:** a whole URL on another host is refused (`URL_NOT_ON_CONNECTION`), so the key cannot be sent elsewhere. With no connection, `path` may be a whole `https://` address.
- **Bodies:** JSON by default; `bodyType: 'form'` or `'text'`. The answer is parsed as JSON when it is JSON, else text.
- **Not yet:** paging through many pages of results. (The service readers below page by themselves.)
- **One copy of the call:** `lib/apiCall.js` (`send`, `json`) — the address, sign-in, retries and the 401 renewal — is shared by `http-request` and the service readers.

## Reading a service into a table: Shopify, Google Sheets, Meta Ads, Google Analytics

Three actions read a service page by page and load the rows into a table, with the **same target inputs as `file-upload`** (`dbType`, `dbConnection`, `targetTable`, `primaryKeys`, `mode`, `movementId`, `batchSize`, `concurrency` — `lib/uploader/toTable.js`, one copy). Each signs in with a **saved API connection** (`connectionInfoId`, resolved by the host), so no key is ever in a step or a run's record.

Every one of them:
- **logs each page** with its row count (`system.log`), and how far a background report has got;
- **can be stopped** (`system.signal`): no further page is asked for;
- **stops past `maxRows`** (`TOO_MANY_ROWS`, naming the limit) — the host fills it with the plan's rows per import;
- **takes a job's range**: `since` / `until` (days, both included) when typed, else the job's `window` `{ from, to }` (`to` not included).

| action | connection (`baseUrl` + `auth`) | reads |
|---|---|---|
| `shopify-analytics` | `https://<shop>.myshopify.com/admin/api/2026-10`; `oauth2` at `https://<shop>.myshopify.com/admin/oauth/access_token` with the app's client id and secret, `header: 'X-Shopify-Access-Token'`, `prefix: ''` (a Dev Dashboard app installed on the store; a 24-hour token, renewed) — or `apiKey` in that header for an older `shpat_…` token. The app needs **`read_reports`**. | `shopifyqlQuery`. A report without its own `LIMIT` is read `LIMIT 1000 OFFSET n` (an answer holds at most 1,000 rows), in a fixed order. Numbers by the column's `dataType`. `THROTTLED` waits for the budget's `windowResetAt`. A ShopifyQL mistake fails with Shopify's words (`SHOPIFYQL_INVALID`). |
| `google-sheets` | `https://sheets.googleapis.com/v4`; `serviceAccount` (share the sheet with the key's `client_email`) or `oauth2` + `authorization_code`; scope `https://www.googleapis.com/auth/spreadsheets.readonly` | `values.get` in pages of 10,000 rows, unformatted. Columns the sheet formats as a date / time / date-time are turned from day numbers into ISO text. Blank headers become `column_<n>`, repeats `_2`; empty rows skipped. A tab that is not there names the tabs that are. |
| `meta-ads` | `https://graph.facebook.com/v<version>` (the version lives in the connection); `bearer` with a system user token that has **`ads_read`** | A background Insights report per ad account (`POST /act_<id>/insights`, its status asked every 3 s, then `paging.next`). Numbers made numbers, `*_id` kept as text; list measures (`actions`, …) become a column per type (`actions__link_click`). Rate limits (codes 4, 17, 32, 613, 80000–80014) wait and try again. No range: the last 30 days. **`rows`**: `results` (the report, default), `actions` (a row per ad, day and action: `action_type`, `actions` = its count, `action_value`; always at the ad), or `campaigns` / `adsets` / `ads` (`GET /act_<id>/<rows>`, every page: names, status, objective, budgets in the currency's minor unit, dates; the id named `campaign_id` / `adset_id` / `ad_id`; no date range). |
| `google-analytics` | `https://analyticsdata.googleapis.com/v1beta`, the connection's `propertyId` (or the `propertyId` input: the number in Admin → Property details, never the `G-` id); `serviceAccount` with scope `analytics.readonly` — the key's `client_email` a **Viewer** on the property, the **Google Analytics Data API** on in its Cloud project | `POST /properties/<id>:runReport`, pages of 10,000 in a fixed order (every dimension ascending), the next page by `offset` until `rowCount`. `date` (20261210) becomes 2026-12-10, metrics numbers, other dimensions text. At most 10 metrics and 9 dimensions (refused before asking). Refusals say what to do: `GA_PERMISSION` (add the Viewer), `GA_API_DISABLED` (turn the API on), `GA_INVALID` (Google's reason), `GA_QUOTA`. No range: the last 30 days. |

**Outbound calls.** These reach `*.myshopify.com`, `*.googleapis.com` and `graph.facebook.com` — only once a company has saved a connection to that service — and `docs.google.com` for a sheet read by its link.

### A Google Sheet by its link, and only its new rows

**No connection.** A sheet shared as **"Anyone with the link"** (it opens in a private window) is read with no key and no sign-in: leave `connectionInfoId` empty and give the link. The rows come from Google's query address (`…/gviz/tq`, JSON with each column's type), so numbers stay numbers and dates arrive as ISO text (`2026-12-31 11:53:50`), not as `31/12/2026` a database would misread. The header is row 1. A sheet that is not shared that way is refused with what to do (`SHEET_NOT_PUBLIC`: Share → General access → Anyone with the link → Viewer); a wrong link with `SHEET_NOT_FOUND`. The tab is `sheet` (its name), else the `gid` in the link, else the first; `sources.parts` lists the tabs from the sheet's public page.

**Only the new rows.** Rows are numbered as data rows (1 = the first under the header). `afterRow: n` reads only the rows after row `n`, and Google is asked for them alone (`select * limit … offset n`): on a 158,000-row sheet, 4 KB in 3 s instead of 27 MB. Every read ends by telling the host where it ended:

- the `move` action returns **`output.sourceState`** `{ lastRow, check }`: the last data row read and a fingerprint of its values (both ways: by link and with a key);
- **`sources.rowCheck('google-sheets', input, n)`** gives row `n`'s fingerprint now (null when there is no such row).

Before asking for only the new rows, a host compares `rowCheck(lastRow)` with the last run's `check`. Rows put in, taken out or sorted above `lastRow` change it, and the host reads the whole tab instead. Edits to rows already brought do not change it, so a host also reads the whole tab now and then (BI: once a day). Write the new rows **staged** so a failed run adds none.

Measured on a real 158k-row sheet into Postgres: the whole tab in 40 s, the 6 rows added in the next 90 s in 2.6 s.

**A Google quirk.** A cell whose value does not fit its column's type (a stray letter in a date column) comes back empty from the query address. On that sheet: one cell in 158,000 rows.

## Getting a token: `get-access-token`

The first step of most API work, as a step of its own with a fixed form, so nobody writes a request just to log in:

**In a workflow, the login is a saved API connection** (`connectionInfoId`, signing in by `login` or `oauth2`), picked or made from the step's own picker. A step's inputs are recorded on every run, so a password typed into the step would sit in the run's history; the host resolves the id to `connection` only for the call (`resolveConnections`), as for every other step. The step then needs nothing else:

```js
await runAction({ name: 'get-access-token', input: { connectionInfoId: 'delivery-login' } })   // resolved by the host
```

The plain fields below are for scripts and tests; a form leaves them out (`hidden`) unless one is already set.

```js
var t = await runAction({ name: 'get-access-token', input: {
  loginUrl: 'https://track.example.com/api/login',
  body: { username: 'ops', password: '…' },        // the host seals it: it holds the password
  tokenPath: 'data.token',                          // where the token is in the answer
  expiresInPath: 'data.expires_in'                  // optional: how long it lasts
} })
// → output { token, expiresAt, header: 'Authorization', prefix: 'Bearer', value: 'Bearer eyJ…',
//            origin: 'https://track.example.com', ref }

await runAction({ name: 'http-request', input: {
  method: 'GET', path: 'https://track.example.com/api/rates',
  signInWith: t.output                              // in a workflow: "{steps.token.output}"
} })
```

| input | |
|---|---|
| `connectionInfoId` | a saved API connection signing in by `login` or `oauth2` — what a workflow uses |
| `loginUrl` | the sign-in address, a whole `https://…` (without a connection) |
| `method`, `bodyType` | `POST`; `json` or `form` |
| `body` | the login. Marked `secret: true`: a host seals it and never shows it again |
| `tokenPath` (required) | where the token is in the answer: `data.token`, `access_token` |
| `expiresInPath` | where the answer says its lifetime in seconds |
| `lastsSeconds` | its lifetime when the answer does not say: `86400` for a 24-hour token |
| `header`, `prefix` | how it is sent: the connection's, else `Authorization` / `Bearer`; `Token`, or `''` for none |
| `apiBaseUrl` | the API it is for, when not the connection's address (or the sign-in's). The token is sent nowhere else |
| `refreshUrl`, `refreshTokenPath` | renew with a refresh token (`{ grant_type: 'refresh_token', refresh_token }`) instead of the password |

- **The output is only how to send the token** — never the answer, never the password. `token` and `value` are marked `secret: true` in `outputSchema`, for a host to mask in a run's history.
- **Renewed by itself.** An `http-request` with `signInWith` uses the kept token while it lasts (a minute early, or at half its life when it lasts under two minutes), renews it when it ran out — with the refresh token when there is one, else by signing in again — and on a **401** signs in again and tries once more. A refused refresh token falls back to a full sign-in.
- **Sent only where it is for:** an `http-request` to another address than `origin` is refused (`TOKEN_NOT_FOR_URL`).
- **Kept apart per tenant:** the key is the sign-in AND the application and tenant the run is in (`@xeplr/db`). Two companies with the same login sign in separately.
- **Where it is kept.** With `XEPLR_RUNS_STORE=redis` and `ENCRYPTION_KEY` (settings an app running several processes already has), in Redis through `@xeplr/utils`' cache client: shared by every process, kept across restarts, **sealed** with `ENCRYPTION_KEY`, under `REDIS_PREFIX` + `xtokens:v1:`. Otherwise, or when Redis does not answer within 1.5 s, in this process's memory, which a restart forgets (the next call signs in again). The sign-in itself is kept 30 days (sealed), so a later step can renew a token that ran out; the token is used only until its time.
- **Stoppable:** the sign-in honours the run's stop switch and `timeoutMs`.
- **One copy:** a saved connection's `login` / `oauth2` and this step sign in through the same code (`lib/signIn.js`), and share the kept token: an `http-request` on that connection after the step does not sign in again.

## Where files are: one data root, a folder per tenant

**`XEPLR_DATA_DIR` is required** (`requiredEnv` — spread it into your `env.required.js`). Every file any step reads or writes is inside the folder of the tenant the work runs as, and nowhere else (`lib/dataDir.js`):

```
<XEPLR_DATA_DIR>/<applicationId>/<mtId1>/<mtId2>/…
```

- **The application** is the one registered with `@xeplr/db`'s `registerApplication()`, which a host calls at boot. A company id is minted per app, so company 42 of BI and company 42 of ERP never share a folder. No application registered → refused.
- **The tenant** comes from the context every query runs in: a request after the membership gate, a job, or a workflow run (`runWithMt`). **Never from a step's input.** An app with no tenancy registered is one tenant: `<root>/<app>`.
- **A step names files inside its folder:** `bank/inbox/sept.csv`. A full path is accepted only when it is already inside, such as what an earlier step returned (`file-list`'s `path`). Anything else is refused (`PATH_NOT_ALLOWED`): a path elsewhere, `../`, a symbolic link pointing out, or an address (`http://…`, `file://…`). `../` and links are followed to the real path before the check; a path that does not exist yet is checked by its nearest existing folder.
- **`*` at a level** (a job for every company) is a folder of its own, `_all`, which no company's step reaches. **No tenant at all is refused** (`NO_TENANT`) — never the root — as a query with no tenant finds nothing.
- **Temporary files** (db-fetch and email-read spools, uploader batches, an export or email download nobody named) go in the tenant's `tmp/`.
- **Not defaulted:** a missing or relative `XEPLR_DATA_DIR`, or one that does not exist, is refused by name (`DATA_DIR_UNSET`). A wrong root that boots would read as empty data rather than as an error.

Which inputs are checked: `file-list` `folder`; `file-read` / `file-delete` `path`; `file-move` `from` and `to`; `file-upload`'s local source (`sourcePath`, and every local-source operation); `db-push` `filePath`; `export-table` `rowsFile` and `outputPath`; `export-pages` `outputPath`; the email download steps' folder; and `email-send` attachments.

**`email-send` attachments** are `{ filename, path }` (inside the folder) or `{ filename, content }`. `href` and `raw` are refused, and so is a body that is not text: the mail library reads `path`, `href` and `html: { path }` from disk or from the network, so an unchecked one would mail the server's own settings or fetch an internal address.

`dataDir` is exported (`resolve(name)`, `tenantFolder()`, `scratch()`, `nameOf(path)`) for a host's own code that keeps files per tenant. It is `@xeplr/db`'s (peer ^1.1.0), the one copy every package uses.

**From 1.x:** `XEPLR_FILE_ROOTS` and `XEPLR_ACTIONS_TMP_DIR` are gone. Set `XEPLR_DATA_DIR`, call `registerApplication()`, and run actions inside a tenant context (jobs and the workflow engine already do). A saved path outside the tenant's folder is refused until its files are moved in.

## Saving files: names, and a name already taken

Every action that saves a file follows one rule (`lib/fileNames.js`): `email-download-attachments`, `email-download-email` and `export-table`.

**`fileName`** (the email steps) or **`outputPath`** (`export-table`) is a template with two kinds of placeholder:

| | filled in by | examples |
|---|---|---|
| `{…}` | the workflow, before the step runs | `{trigger.window.from\|date:YYYY-MM}`, `{item.from}` |
| `[…]` | the action, from the file itself | attachments: `[original]` `[name]` `[ext]` `[n]` `[id]`; a whole email: `[subject]` `[id]` `[ext]` |

```
Bank-{trigger.window.from|date:YYYY-MM:Asia/Kolkata}-[original]   →  Bank-2026-09-statement.csv
```

- **Why two kinds:** the engine fills every `{…}` first, so a file's own placeholders in `{…}` would be blanked before the action saw them.
- **A placeholder the file does not have** is refused, listing the ones it has. A name that comes out empty is refused.
- **A name never leaves its folder:** `/ \ : * ? " < > |` become `_`, and `.` or `..` is refused. Spaces are kept.
- **No `fileName`:** a random prefix and the original name, as before.

**`ifExists`**, when the name is already taken:

| | |
|---|---|
| `fail` (default) | The step fails with `FILE_EXISTS`, naming the file, and **nothing is written**. A second run for the same period is caught, not repeated. |
| `skip` | Not written; listed in `existing[]` (`export-table`: `skipped: true`), so the next step can branch on "already downloaded". |
| `overwrite` | Replaced. Two files of one step with one name still get a suffix, so neither is lost. |
| `addSuffix` | `Bank-2026-09 (2).csv`, the next free number. |

Decided for the whole step before anything is written, so `fail` never leaves half a batch.

## Export

**From a workflow:** `rows` can be plain records, as a fetch or the data step gives them (`{ ref: 'A1', amount: 500 }`). Columns pick them by `key` (default: the header). With no columns, every field of the first row, in order. `outputPath` follows [Saving files](#saving-files-names-and-a-name-already-taken).

`export-table` also writes rows that arrive **already presented**: which columns, in what order, under what heading, and for each cell its raw value and the text a reader saw. The action knows nothing of reports or pivots; the caller decides all that (in xeplr-bi, `report-engine`'s `presentTable` does). Each format takes what it needs:

| format | writes | from |
|---|---|---|
| `csv` | RFC 4180; a UTF-8 byte-order mark so Excel reads `₹` and accents; a text cell starting with `= + - @` gets a leading `'` (no formula injection; numbers untouched) | `values` |
| `xlsx` | numbers and dates as **real typed cells carrying the column's Excel number format** (`"₹"#,##0.00`, `0.0%`, `mmm yyyy`, `#,##0.0,,"M"`), so the sheet looks like the screen and still sums; an optional title and subtitle; a bold, frozen header with an autofilter; bold subtotals and a tinted total row; column widths from the first 200 rows; **formulas** — a value `{ formula: 'C{row}/30*B{row}' }` is a formula cell in the column's number format (`{row}` this row, `{first}` the first under the header, `{prev}` the row above: a total's `SUM(D{first}:D{prev})`), worked out when the file is opened. Excel's 1,048,576-row limit is respected (`truncated`) | `values` |
| `pdf` | each cell exactly as displayed, numbers right-aligned by `align`, header repeated on every page, landscape past 6 columns, "Page x of y", bold or tinted total rows. Capped at 5,000 rows (`maxRows`) with a closing note | `display` |
| `parquet` | one `.parquet` file of the raw values, typed (numbers, dates, booleans as themselves), the headers as column names (a repeated header gets ` (2)`). For pandas, DuckDB or a warehouse — see [Parquet](#parquet-the-hand-off-to-python-and-warehouses) | `values` |

```js
await runAction(builtins.exportTable, {
  format: 'xlsx',
  document: {
    title: 'Sales by region', subtitle: 'Date: Current financial year',
    columns: [
      { header: 'Region' },
      { header: 'Month', kind: 'date', numFmt: 'mmm yyyy' },
      { header: 'Revenue', kind: 'number', numFmt: '"₹"#,##0.00', align: 'right' }
    ]
  },
  rows: [{ values: ['North', '2024-01-01', 1234.5], display: ['North', 'Jan 2024', '₹1,234.50'], kind: 'detail' }]
  // or rowsFile: an NDJSON file, one row per line — streamed, never held
})
// → { filePath, fileName, contentType, bytes, rows, truncated }
```

- **Streaming.** CSV and Excel stream rows to disk, from `rows` or from `rowsFile` (NDJSON, one row per line, as `streaming.spool` writes it); 200,000 rows to xlsx take about 2 s in flat memory: `test/export/export-table.test.js` checks the **live heap** while they are written (garbage collected every 100 ms, peak kept) stays under 20 MB. Streaming uses about 6; holding the rows would be 38 or more. It once measured RSS, which swung 175–235 MB on the same code and failed one run in three. Our own xlsx writer runs on `fflate`. `exceljs` was rejected: it pulls a `uuid` with a published advisory and has had no release since December 2024.
- **Fonts.** pdfkit's built-in fonts cannot draw `₹` or non-Latin text; a missing glyph draws as nothing. The PDF embeds **DejaVu Sans Condensed** (the `dejavu-fonts-ttf` peer). Pass `document.font` / `boldFont` (TTF/OTF paths) for scripts it lacks. Only the glyphs used are embedded.
- **Output** goes to `outputPath` (a name inside the tenant's folder), or to a new directory in its `tmp/` with a file named after the title. A failed export leaves no half-written file.

`export-pages` lays out `pages: [{ blocks }]`, each block positioned by **fractions** of the page's content box (A4 landscape by default):
- `text` (`text`, `size`, `bold`, `color`, `align`)
- `table` (`title`, `columns`, `rows`; drawn inside its box, and rows that don't fit are counted as "+N more rows")
- `image` (`src` must be a **PNG or JPEG data URL**: no fetching, no SVG, no markup)
- `rect` (`fill`, `stroke`, `radius`)
- `line`

**`page: { width, height }`** (points, 72–14,400 each) makes every page exactly that size, edge to edge: no margins, no title and no footer or page numbers. It is for a PDF *of the screen*: a board captured as one image, posted as a single `image` block at `x: 0, y: 0, w: 1, h: 1` on a page the board's own size. Nothing is scaled, so what you see is what you get. Without `page`, the layout is A4 with margins, the title on page 1 and a footer on each page, as before.

What it is given is assumed to come from a browser, so it is bounded: 50 pages, 200 blocks a page, 8 MB per image, 500 table rows, and 5,000 characters of text. An image that will not decode draws a note in its box instead of failing the whole file.

Peers (optional, needed only by the format used): `fflate` for xlsx; `pdfkit` and `dejavu-fonts-ttf` for pdf; `@duckdb/node-api` for parquet. `writers` (`getWriter`, `INFO`, `SUPPORTED`) is exported for code that wants a writer without the action.

## Parquet: the hand-off to Python and warehouses

For moving rows between programs — Node to a Python model and back, or into a warehouse — NDJSON is the wrong file: every row repeats every column name, numbers are text, and a date comes back a string the reader has to guess. **Parquet** is stored by column and compressed (typically several times smaller), keeps each column's type, and pandas, pyarrow and DuckDB read it many times faster. It is written **by DuckDB** (already a peer here), not by a JavaScript Parquet library: native, multi-threaded, and correct on dates, timestamps and decimals.

**A stream becomes a folder of parts.** A Parquet file cannot be appended to and is unreadable until its last byte (its index is written at the end), so rows stream into a folder:

```
<folder>/part-00001.parquet    partRows rows each (default 100,000)
<folder>/part-00002.parquet
<folder>/_done                 written last: { rows, parts }
```

Rows go into a table in a DuckDB of their own, in memory; at `partRows` it is copied out as the next part and emptied. **Memory stays about one part, whatever the total, and each row is written to disk once.** A part is written under a dot-name and renamed when whole, so a reader never sees half of one. Every reader takes the folder as one table and ignores `_done`:

```python
df = pandas.read_parquet('<folder>')                     # pandas / pyarrow
duckdb.sql("SELECT * FROM '<folder>/*.parquet'")         # DuckDB
```

Keep parts large (the default): thousands of tiny parts cost a file open each, which on a network disk (EFS) is a round trip.

```js
var p = actions.parquet;
var done = await p.writeAll(rows, { dir, columns?, partRows?, signal? });
// → { path, parts: ['part-00001.parquet', …], rows, bytes, columns }
for await (var row of p.readRows(done.path)) { … }        // a file or a folder
await p.columnsOf(done.path);                              // [{ name, type }]
var w = p.open({ dir }); await w.write(row); …; await w.close();   // or abort()
```

`{ file }` instead of `{ dir }` writes one file at close, its rows held until then — for a bounded export (`export-table`), not a stream.

**Types.** `columns: [{ name, type }]` (the logical types every driver speaks) are used as given; otherwise they are inferred from the first `scanRows` (1,000) rows by the uploader's own inference. A column with no value yet in those rows keeps the scan going until it has one, up to one part (`partRows`, 100,000 rows) — so a column that starts empty and later holds numbers is still a number column, as it was in JSON lines; empty for a whole part, it is text. A value lands as it would in a DuckDB table — the DuckDB driver's type map and coercion are used as they are: `number` → DOUBLE, `datetime` → TIMESTAMPTZ, `date` → DATE, `boolean`, objects and arrays → JSON (read back as their text). `db-fetch` with `mode: 'table'` declares the table's own types, so a Postgres `numeric` (which reaches node as a string) is a number in the file, not text.

**Refused, never bent:**
- A value that does not fit its column fails the write — `Row 6: column "amount" (number) cannot hold "twelve"` (`code: 'PARQUET_ROW'`).
- A field no earlier row had fails it too: a folder has one set of columns, and dropping a field quietly is worse than stopping. Declare the columns when the first rows do not show them all.
- A failed or stopped write (`signal` → `code: 'STOPPED'`) removes the parts it wrote and writes no `_done`.

Our bookkeeping columns (`__xeplr_id__`, `__xeplr_movement_id__`) never come along, as in every load. No rows with declared columns gives one empty part (a reader still finds the columns); no rows and none declared gives only `_done`, which reads as empty.

**A query, written by the database itself** (`writeQuery`, `lib/formats/queryToParquet.js`). When no row needs work on the way, the database hands the whole result over at once, and no row passes through JavaScript:

```js
var done = await p.writeQuery({ dbType, connection, sql, dir, select?, signal?, timeoutMs? });
// → { path, rows, bytes, columns: [{ name, type }] }   the same folder: part-00001.parquet, _done
```

- **DuckDB:** `COPY (SELECT …) TO '<part>'`, the file opened read-only. DuckDB writes it in native code, across threads.
- **Postgres:** one bulk export, `COPY (SELECT …) TO STDOUT` as CSV (`pg-copy-streams`), its bytes piped to a file and never parsed here. An in-memory DuckDB then reads that file with each column's own Postgres type (`PG_TYPES`; a quoted empty text stays text, never a null) and writes the part. No DuckDB extension is needed, so it works on a server that can only reach npm and PyPI.
- **`select(columns)`** shapes what is written, as a DuckDB select list over the query's columns (`[{ name, type }]`, DuckDB types): renames, casts, constants. Without it, every column as it is.
- **`sql` carries no parameters:** Postgres's COPY takes none, so the caller inlines its values first.
- **A stop (`signal`) or the time limit (`timeoutMs`) ends the database's work**, not only ours (Postgres: `pg_cancel_backend` from a connection of its own, and `statement_timeout`). A failed write leaves no part and no `_done`.
- Any other database is refused in words (`code: 'QUERY_TO_PARQUET'`); use `open`/`writeAll` there.

Why: an AutoML training read 77 lakh rows one at a time into a Parquet file, 3–4 minutes before Python started. Test: `test/formats/query-to-parquet.test.js` (2,00,000 rows from real Postgres and DuckDB, every type and awkward value, a stop and the time limit).

In a workflow: `db-fetch` (`format: 'parquet'`) → the step that reads it → `db-push` (`filePath`: the folder). `export-table` with `format: 'parquet'` writes one typed file under the headers as column names (made unique).

## Uploader

`uploader.upload(opts)` is what `db-push`, `db-move` and `file-upload` use:

```js
await actions.uploader.upload({
  source,                 // async iterable of row objects
  driver,                 // actions.drivers.db.getDriver('postgres')
  connection,             // config object or an open pool
  targetTable, movementId,
  queue,                  // a SqlQueue from @xeplr/utils/lib/queue
  primaryKeys,            // optional → upsert
  columns,                // optional [{ name, type }] — declared; skips inference
  batchSize: 5000, firstBatchScanRows: 1000,
  metaStore, mtId1, mtId2, mtId3, mtId4, details,
  errorTable, batchDir, keepBatchFiles, onProgress,
  signal,                 // optional AbortSignal: stop on request
  staged,                 // optional: see Staged loads
  run,                    // optional { kind: 'workflow' | 'job', id }: which run made it, recorded on the movement (runOf(system))
  addColumns              // optional: a column the table lacks is ADDED (typed from the values) instead of refused
})
// → { movementId, tables: { main, errors }, columns, totalRows, totalBatches, completed, dropped, errorRows, aborted, merged, mode, versioned, durationMs }
```

`onProgress({ rowsRead, batches, rowsWritten, phase? })` fires after each batch is read, with `rowsWritten` from the write queue's own count, so a caller can show both and see whether writing keeps up. After the read, while the queue drains, it fires again each time the written count moves (`phase: 'writing'`), never on a bare timer, so a stuck write goes quiet.

`signal` (an `AbortSignal`, passed to db-move as `system.signal`) stops a running movement: the writes still queued are dropped at once (in-flight ones settle), the read stops at the next batch, and it ends with an error whose `code` is `'STOPPED'` (the runner keeps `error.code`), neither a failure nor a success. What it wrote stays, under its `movementId`, for the caller to roll back or keep.

Rows are spooled to NDJSON files on disk between source and database. From the first batch it creates, if missing: the target table, `<targetTable>_import_errors` (`movement_id`, `row_num`, `error_description`, `underlying_sql`, `raw_row`, `recorded_at`), a `__xeplr_movement_id__` column, and a unique index on `primaryKeys` (not on DuckDB: its upserts are staged and keep none). Server dialects also add `__xeplr_id__`; DuckDB does not.

**Rows the database refuses are kept, in `<targetTable>_import_errors`.** When a batch fails, the queue splits it until it finds the rows the database will not take; each one is written to the error table with `row_num` (its 1-based place in the source, so the first data row is 1), `error_description` (the database's own message and code, e.g. `… violates check constraint "t_qty_check" [23514]`), the statement, and `raw_row` (the row as JSON, every column). They load nowhere else, so this table is the only way to see, fix and re-load them. `errorRows` in the result says how many were recorded: `{ recorded, notRecorded, reason? }`. Recording is best-effort and never fails the movement; `notRecorded` counts rows that could not be written (with the first `reason`). Rows dropped because the movement gave up (stopped, aborted) are counted in `dropped` but were never refused, so they are not recorded. Rolling a movement back deletes its error rows too. A queue's own `onErrorTable` hook still runs first. The statement is built once for every dialect (`lib/drivers/db/errorRows.js`), exposed per driver as `buildInsertErrorRowsSql(table, movementId, entries)`.

Logical types and what each driver creates:

| type | postgres | mysql | mssql | duckdb |
|---|---|---|---|---|
| string | TEXT | LONGTEXT | NVARCHAR(MAX) | VARCHAR |
| number | NUMERIC | DECIMAL(38,10) | DECIMAL(38,10) | DOUBLE |
| boolean | BOOLEAN | TINYINT(1) | BIT | BOOLEAN |
| date | DATE | DATE | DATE | DATE |
| datetime (an instant) | TIMESTAMPTZ | DATETIME(6), in UTC | DATETIME2, in UTC | TIMESTAMPTZ |
| localdatetime (no zone) | TIMESTAMP | DATETIME(6) | DATETIME2 | TIMESTAMP |
| object / array | JSONB | JSON | NVARCHAR(MAX) | JSON |

**Dates and times follow three rules, on every driver** (`lib/drivers/db/dateValues.js`, the one copy):

1. **A `date` is copied as the same day.** MySQL/Postgres/SQL Server `DATE` → `date`.
2. **A date-time with a zone is copied as the same instant**, stored in UTC. MySQL `TIMESTAMP`, Postgres `timestamptz`, SQL Server `datetimeoffset`, DuckDB `TIMESTAMPTZ` → `datetime`.
3. **A date-time without a zone is copied as its digits**, `10:00` stays `10:00`, and stays zoneless. MySQL `DATETIME`, Postgres `timestamp`, SQL Server `datetime`/`datetime2`/`smalldatetime`, DuckDB `TIMESTAMP` → `localdatetime`. Which zone it was recorded in is declared where it is used (a cube's source zone), never guessed here.

**Nothing reads the machine's time zone.** The MySQL session is pinned to UTC (`SET time_zone = '+00:00'` on every connection), SQL Server to `useUTC: true` (after the caller's options), Postgres returns `date` and `timestamp` as text, and DuckDB opens with `TimeZone = 'UTC'`. Every JS `Date` is read with `getUTC*`, and a string with no zone is read as UTC, never handed to `new Date()`. `test/dates-across-zones.test.js` moves a real table from each of the three databases into DuckDB with the process in India time and in New York time, and the two must store the same values.

**An existing target column that is zoned but receives a zoneless source column is retyped once** to zoneless, keeping its digits (Postgres and DuckDB; `buildRetypeToLocalDateTimeSql`). Tables created before this rule held those values as instants.

Inference (`inferColumns`): any array → `array`; any object → `object`; all `Date` or ISO-date strings → `datetime`; all booleans → `boolean`; all numbers → `number`; anything else, or all null → `string`.

### Staged loads

With `staged: true` a load **never writes into its target while it runs**. Batches land in `<targetTable>__xeplr_staging` (made empty, shaped like the target, at the start). When every batch is in, one transaction moves them into the target and writes a row to `__xeplr_loads` (`movement_id`, `target_table`, `inserted`, `replaced`, `committed_at`); then the staging table is dropped. `merged` in the result is `{ inserted, replaced }`; `onProgress` reports `phase: 'merging'` just before the move.

- **Stopped, failed, aborted or killed before the move**: the target is untouched. The staging table is dropped (or, after a crash, by the next load's start). Undoing it costs what the load wrote, never what the target holds; there is nothing to roll back.
- **Crash during the move**: the transaction is discarded on reopen and the target is as it was.
- **Did it land?** `uploader.wasCommitted({ driver, connection, movementId })` reads the ledger row, written in the same transaction as the move: a row means it landed, `null` means nothing did. No scan of the target.
- **Upsert, on Postgres, MySQL and SQL Server**: one statement upserts the staged rows through the target's unique index (`ON CONFLICT … DO UPDATE` / `ON DUPLICATE KEY UPDATE` / `MERGE`), one staged row per key (which of two rows staged for the same key wins is not defined, as between parallel batches of an unstaged upsert); rows with an empty key are all inserted. MySQL's staging table drops the copied `<targetTable>_upsert_uniq`, so a key staged twice is not refused. Rows keep their identity (an `UPDATE`, never a delete and re-insert), so other tables' foreign keys to them are safe.
- **Upsert, on DuckDB** replaces target rows whose key is staged (`DELETE … USING` staging, then `INSERT`). Within one load the last row staged for a key wins, as under `ON CONFLICT DO UPDATE`; rows with a NULL key match nothing and are kept. **No unique index**: a staged load drops `<targetTable>_upsert_uniq` and never creates it. DuckDB's DELETE through an index that a killed load left out of step with its rows fails with "Failed to delete all rows from index", and that failure invalidates the whole database.
- **A range** (`replaceFrom: { column }`, staged append only, no `primaryKeys`) replaces the target's rows from **the earliest staged value** of `column` on by the staged ones, in the same one transaction: *re-load the last N days*, for a table with no key or a date with no time, where reading "past the latest" would duplicate today on every run. The caller reads the source from its cutoff; the boundary is taken from what that read brought, never from a date passed in, because a cutoff computed elsewhere sits a time zone away (a `DATE` read as UTC midnight here, compared at local midnight at the source) and a day deleted but not read back is lost. Nothing staged deletes nothing. `merged.replaced` is the rows deleted.
- **Cost** is one statement at the end. Measured with 50 lakh staged rows into 50 crore: append 0.3 s (independent of the target's size), upsert 0.4–7 s depending on how widely the replaced keys are spread.

**Every database stages** — DuckDB in `duckdb.js`, Postgres, MySQL and SQL Server through one shared `drivers/db/staging.js` (staging table `LIKE` the target, with its NOT NULL and CHECK constraints): a staged append, a whole-table Replace, a range (`replaceFrom`), changed files (`replaceFiles`, below) and an upsert (each dialect's `upsertFromStagingSql`). The `__xeplr_loads` ledger is DuckDB's.

**Changed files** — `replaceFiles: { column, sourceType, files: [{ path, size, modified }], all? }`, staged, no `primaryKeys`: the one transaction deletes the target rows whose `column` holds one of these paths, moves the staged rows in, and records each file in **`__xeplr_files`** (`target_table`, `source_type`, `file_path`, `file_size`, `file_modified`, `movement_id`, `loaded_at`) — so the rows and the record of what was loaded never disagree, even after a crash. `all: true` (the table was emptied for this load) starts the record over. `drivers/db/staging.js loadedFiles(driver, pool, table, placeholder)` reads it back. Tested on all four databases (`test/move-files.test.js`), including a move that fails on its last statement and leaves both the rows and the record as they were.

A driver opts in by implementing `prepareStaging`, `mergeStaged`, `dropStaging` (and `committedMovement` for the ledger); `upload` refuses `staged` for one that does not. A driver that sets `stagesUpserts: true` (DuckDB) has every upsert staged, asked or not.

### Import modes

`mode` says what the target must be, checked before a row is read:

| mode | the table | then |
|---|---|---|
| `'new'` | must not exist | created from the file. One that exists is refused ("already exists. Choose Append … or Replace …"), nothing written |
| `'append'` | must exist | the rows are added. A name that matches no table is refused: a typo is not a new table |
| `'replace'` | must exist | **staged**: the rows go to `<table>__xeplr_staging` while the import runs; when all are in, one transaction empties the table and moves them in. Stopped, failed or killed before that, the table is as it was. `merged` is `{ inserted, replaced }`, `replaced` being the rows it held before. No `primaryKeys` (that is an upsert), no `replaceFrom` |
| omitted | | created if missing, else appended (as before modes existed) |

A refused target throws with `code: 'TARGET_REFUSED'`. The mode is recorded on the import (`import_meta.meta.mode`), and **a Replace cannot be rolled back**: deleting its rows would leave the table empty, not as it was, so `uploader.rollback` refuses it.

On Postgres, MySQL and SQL Server the staging table is shaped like the target (`lib/drivers/db/staging.js`; each driver gives only how to create it and how to run a transaction), so a row the target refuses is refused while staged and recorded in the error table like any other. Postgres copies NOT NULL, defaults and CHECKs (`LIKE … INCLUDING DEFAULTS INCLUDING CONSTRAINTS`); MySQL copies everything (`CREATE TABLE … LIKE`); SQL Server copies columns, NULL-ness and identity but not CHECKs (`SELECT TOP 0 * INTO`), so there a row only a CHECK refuses fails the final move, which leaves the table as it was. These three stage only a whole-table Replace (`stagedReplaceOnly`); DuckDB stages upserts and range replaces too.

**Before loading: the file against the table.** `uploader.compareToTable({ driver, connection, targetTable, columns })` → `{ exists, matched, extra, missing: [{ name, required }] }`, matched by exact name, the framework's columns left out. `extra` (in the file, not the table) means the import will be refused; `missing` columns are left empty, and `required` ones (no empty value, no default) mean every row will be refused. `formats.columnsOf(format, filePath, { sheet? })` gives a file's columns from its first row. Every driver's `getTableSchema` now says `nullable` and `hasDefault` (an identity or auto-increment counts as a default).

### The uploader's own tables

Beside the tables it loads, the uploader makes its own: `<table>_import_errors` (refused rows), `<table>__xeplr_staging` (a staged load in progress), in a DuckDB file `__xeplr_loads` (its ledger), and `__xeplr_files` (the files a file movement loaded, per table). `isInternalTable(name)` (also accepts a listing row `{ name }`) says whether a table is one of these, so an app listing a database's tables for people to pick from can leave them out. They still exist and are read where they belong.

It also adds its own columns to every table it loads: `__xeplr_id__` (Postgres, MySQL, SQL Server) and `__xeplr_movement_id__` (every target), the row's id and the load that wrote it. `isInternalColumn(name)` (or `{ name }`) says whether a column is one of these. **They are never carried into another table:** when a loaded table is loaded somewhere else (an import copied into a cube's warehouse, a move between databases), the uploader drops them from the target's columns, whether inferred from the rows or declared by the caller, and the new load stamps its own. Carried along, they clashed with the target's own column (`Column with name __xeplr_movement_id__ already exists`) and would have marked rows with a load that never wrote them.

### A DuckDB file opens only inside its folder, and reads nothing else

A DuckDB file is a file on the server, and DuckDB can itself read any other one (`read_csv`, `read_parquet`, `read_text`, `glob`, `ATTACH`, `COPY`). On a server holding many companies' files, the driver keeps every open inside one folder:

| Setting on `connect()` | Meaning |
|---|---|
| `root` | The folder the file must be inside: an absolute path. **Omitted: the folder of the tenant the work runs for** (`dataDir.tenantFolder()`, tenant from the context, never from input); with no tenant, nothing opens. The file's real path is checked (by its nearest existing parent), so `..`, a symlink or a full path elsewhere is refused (`code: 'DUCKDB_PATH_REFUSED'`). |
| `trusted` | `true` only for **the caller's own SQL** that reads or writes files (a cube build attaching its replica, a Parquet read or write): DuckDB may then reach files inside `root`, and nowhere else. **Omitted: safe** — DuckDB reads no file but the database itself. |

Either way, after opening the driver runs `SET enable_external_access = false` and `SET lock_configuration = true` (trusted adds `allowed_directories = [root]` first), so a query cannot switch it back. `INSTALL`/`LOAD` of extensions are refused too.

- A host that passes a user's SQL, or a path from a saved setting, opens **safe**. Keep `trusted` for SQL your code writes.
- Give the path DuckDB is to read by its **real** spelling: DuckDB compares the text with `root`, so a symlinked spelling of the same folder is refused. Paths from `dataDir` already are.
- `:memory:` safe needs no root; `:memory:` trusted is confined like a file. `formats/parquet` reads with a trusted `:memory:` whose root is the Parquet's own folder; `writeQuery` opens its DuckDB source trusted, so its `dir` must be inside the source's root.
- One instance per file, mode and root. A read of a file this process already holds **read-write** (same root) is served by that writer, as before; a second writer in the other mode is refused.

`test/drivers/duckdb-confine.test.js` proves it on real files with two companies: another company's file by full path, `..`, a file link and a folder link; `read_csv('/etc/hosts')`, `read_text`, `glob`, `ATTACH`, `read_parquet`, `COPY`, `INSTALL` refused when safe; trusted reading and writing inside its folder only; and that it cannot be switched back on.

### A written DuckDB file keeps no index

DuckDB 1.5.4–1.5.6 has a bug ([duckdb/duckdb#26106](https://github.com/duckdb/duckdb/issues/26106), open upstream): when a process dies with rows still only in the WAL, the next open replays them into the table and the next checkpoint drops them from every index on it. The first `DELETE` that reaches one fails with *"Failed to delete all rows from index"*, which is **FATAL**: the whole file is unusable until the process restarts. Any index, unique or not. A table with no index is unaffected.

So the DuckDB driver, on every **read-write** open of a file:

1. runs `CHECKPOINT` first, which folds a replayed WAL in safely before anything touches it (the upstream workaround);
2. **drops every index** in the file, logging which, so one left from before this rule cannot be what a later crash breaks;
3. **refuses `CREATE INDEX`** on that pool from then on (`ensureUpsertIndex` included).

Upserts need no index: they are staged and match keys in the move. A read-only open changes nothing. `keepIndexes: true` turns 2 and 3 off, only for a file that is never written after its index exists; `:memory:` is exempt, having no WAL to replay. `test/duckdb-index-guard.test.js` kills a real writer process to bring the failure about, proves it still happens on the pinned DuckDB, and proves each step above prevents it.

`uploader.rollback({ movementId, driver, connection, targetTable, metaStore?, queue? })` aborts the movement's queued work, deletes its rows from the target and error tables by `__xeplr_movement_id__` / `movement_id`, and records `rolled-back` (the counts are added to the movement's `meta`, so the mode and run recorded at start stay — a rolled-back movement is still found by `listByRun`). An upsert or a Replace is refused (deleting cannot bring back what they overwrote) — unless the [versions plug-in](#the-versions-plug-in-point) kept that movement, in which case it puts it back.

**Which run made a movement.** `upload({ run })` (db-move, move and the service readers pass `runOf(system)`: a workflow step's `runId`, else a job's `occurrenceId`) records `runKind` and `runId` in `import_meta.meta`; `makeMetaStore(...).listByRun(runId)` returns that run's movements, newest first — what rolling back a whole run has to put back, in order.

### The versions plug-in point

`uploader.setVersioning(plugin)` lets a package **keep what a load overwrites**, so it can be put back. This package keeps nothing itself; the plug-in (a licensed one, in Xeplr's case) decides what and for how long. Without one, behaviour is exactly as before.

```js
uploader.setVersioning({
  wants(ctx),        // { targetTable, dbType, mode, primaryKeys } → true: this load is staged and kept. In the caller's tenant (a licence check goes here). A throw = false.
  prepare(ctx),      // before the move's transaction (DDL): { dialect, query(sql, params) → rows, targetTable, stagingTable, columns, primaryKeys, movementId, replaceAll, replaceFrom, replaceFiles }
  beforeMerge(ctx),  // INSIDE the transaction, before the target changes: ctx + run(sql, params) → rows changed, rows(sql, params) → rows
  afterMerge(ctx),   // after the commit (prune); a failure is logged, never thrown
  rollback(ctx)      // { dialect, pool, targetTable, movementId, meta } → a result, or null = kept nothing (the ordinary rollback decides)
})
```

- `dialect` is the target driver's `versionsDialect`: `{ name, quoteIdent, placeholder(n), query(pool, sql, params), transaction(pool, fn(run, rows)) }` — Postgres, MySQL, SQL Server and DuckDB (on DuckDB, the plug-in runs on the move's own connection).
- Because the copy happens in the same transaction as the change, a row can never change without its old version being kept, and a move that fails keeps nothing.
- **A Replace the plug-in keeps is not emptied first.** db-move and move normally empty the target before reading a row; when `wants` says yes for a Replace into a table that already exists, they hand it to `upload()` as its staged Replace instead (`truncated: false` in the output), so `beforeMerge` sees every old row. A files Replace (`replaceFiles`) and a first load are unchanged.
- **A kept load says so.** `upload()`'s result (and so db-move's and move's output) has `versioned: true`, and its `import_meta.meta` gets `versioned: true`. A screen reads it to offer **Roll back** for a Replace or an upsert, and to say the old rows come back. Without a plug-in, or when `wants` said no, `versioned` is `false` and nothing is added to `meta`.
- The names it may make are reserved and hidden from table pickers: `<table>__xeplr_versions` and `__xeplr_versions_runs` (`isInternalTable`).

### Formats and file sources

| format | reads | notes |
|---|---|---|
| `csv` | stream | `formatConfig`: `columns` (default first row), `delimiter` (`,`), `cast` (true), `skipEmptyLines`, `trim`. |
| `excel` | file path | `.xlsx` via `unzipper` + `saxes`; `sheet`, `startRow`. Date-styled cells arrive as `Date`. Excel's own escapes in cell text are decoded (`_x000D_` → a real line break; `_x005F_` → `_`), and Japanese phonetic runs (`<rPh>`, furigana) are not joined into the value. |
| `json` | stream | A JSON array or NDJSON; buffers the whole file. |
| `parquet` | file path | A `.parquet` file or a folder of parts, streamed a chunk at a time through DuckDB (`@duckdb/node-api`). Typed: no `formatConfig`. |
| `txt` | — | Planned for an upcoming release. |

**Rows pasted into one cell** (`lib/formats/pastedRows.js`). Data copied out of an ERP and pasted into Excel: a value starting with `"` (an inch mark) makes Excel put everything up to the next `"` — tabs, line breaks, whole rows — into that one cell. The rows it swallowed exist nowhere else. Seen for real: 465 rows folded into 11 cells.
- `formats.scanPastedRows(format, filePath, { sheet, onProgress, signal })` → `{ cells, rows, examples: [{ row, column, rows, first }] }` — found, nothing changed. For an import's inspect step. It reads **every row**, so on a CSV of gigabytes it takes minutes: `onProgress({ rowsRead, bytesRead, bytes })` hears how far about once a second and once at the end (`bytesRead` is `null` for Excel, read by path), and an aborted `signal` stops it within a row, throwing `code: 'ABORTED'`. With `maxRows` a file with more rows is **not scanned at all**: a CSV's rows are first estimated from its first MB (`formats.estimateRows(filePath)`, the size over the average line there; exact for a file under 1 MB), and over the limit the answer is `{ cells: 0, rows: 0, examples: [], tooMany: true }` at once. Under it the scan runs and still ends at the first row past the limit, answered the same way, in case the estimate was low. `tooMany` means *not checked*, never *clean*.
- `formatConfig.repairPastedRows: true` on `file-upload` puts them back: the cell splits on its line breaks into the rest of its own row, whole rows, and the start of the last row, whose remaining values are the merged row's later cells. The eaten quotes go back where they opened and closed. The action's output says what it did: `repairedPastedRows: { cells, rows, at }`.
- **Only an exact shape is repaired:** the pieces must have the sheet's column counts (and the cells the last row's values would leave empty must be empty). Ordinary multi-line text never matches, so a genuine note with line breaks is never touched. On the client's real file: 11 of 11 cells, 465 of 465 rows, no recovered entry number duplicating an existing one.
- `pastedRows.decodeOoxml`, `splitPastedRows(rec, headers)`, `expandPastedRows(rows)`, `scanForPastedRows(rows)` for other readers.

File sources (`sourceType`):

| source | reads | login |
|---|---|---|
| `local` | a file or folder inside the tenant's own folder (`lib/dataDir.js`) | none |
| `sftp` | a file or folder on another server, over SSH (peer **`ssh2-sftp-client`**, `^13`) | a saved connection (`connectionInfoId`): `host`, `port` (22), `username`, `password` or `privateKey` (+ `passphrase`), **`hostKey`**, `timeoutMs` (20 s) |
| `sharepoint`, `google` | — | placeholders, not implemented yet |

**SFTP checks the server's key, always.** `hostKey` is the fingerprint `ssh-keygen -lf` prints (`SHA256:…`; several may be given, separated by spaces or commas). A connection without it is **refused** (`SFTP_HOST_KEY`), and the refusal names the key the server showed (`err.hostKey`) so a person can confirm it with the server's owner and paste it in; a key that does not match is refused as a possible man in the middle. Never trusted on first sight. Each call opens its own session and closes it — a stream when it ends, fails or is left early (a sample). Formats that seek (Excel, Parquet) read a local copy in the tenant's scratch folder, deleted once its rows are read. `listFiles`, `openStream`, `openPath`/`release`, `writeFile`, `moveFile`, `deleteFile`. **Outbound calls:** only to the server a company saved.

The login is never in a step's input (which is stored with every run): `file-upload` takes `connectionInfoId`, swapped by the host for `connection` and merged under `sourceConfig`; `move` takes `sourceConnectionInfoId`. Tests: `test/builtins/file-sftp.test.js` against a real SFTP server (`SFTP_TEST_HOST`, `SFTP_TEST_PORT`, `SFTP_TEST_USER`, `SFTP_TEST_PASSWORD`, `SFTP_TEST_HOST_KEY`; locally `docker run -d -p 127.0.0.1:2223:22 atmoz/sftp "tester:<password>:1001:100:upload"`), skipped without them.

## Movement metadata (`xeplr_configs`)

Pass a `metaStore` and each upload records a row in `import_meta`: start, running counters, end status, columns, primary keys, tenant ids and `details`.

```js
var xcfg = actions.attachConfig({ service: 'xeplr-workflow', applicationId: 'xeplr-bi' })
await xcfg.ready()
await actions.runAction(actions.builtins.dbPush, input, { metaStore: xcfg.metaStore })
// xcfg.ImportMeta — BaseModel bound to xeplr_configs; xcfg.db — its knex; xcfg.SERVICE_NAME; xcfg.APPLICATION_ID
```

`ready()` connects through `@xeplr/db` `bootstrapConfigDb` and checks every table there has an `applicationId` column (`assertApplicationIdColumns`). `applicationId` defaults to the application registered with `@xeplr/db`, else `service`, and is read at `ready()`, not at `attachConfig()`.

`uploader.makeMetaStore(knex, { table: 'import_meta', service, applicationId })` builds the same store on your own knex. Without a `metaStore` nothing is recorded.

## Environment variables

| name | required? | meaning |
|---|---|---|
| `XEPLR_DATA_DIR` | **yes** (`requiredEnv`) | The root of all data: absolute, existing. Each tenant's files are in `<root>/<app>/<mtId1>/…`, temporary ones in its `tmp/`. See [Where files are](#where-files-are-one-data-root-a-folder-per-tenant). Files are not cleaned up by `db-fetch` or `email-read`. |
| `XCFG_DB_NAME` | for `attachConfig` | The `xeplr_configs` database name. In `configRequiredEnv`. |
| `XCFG_DB_CONNECTION_INFO_ENCRYPTED` | no | Encrypted server login for `attachConfig`; overrides `XEPLR_DB_CONNECTION`. |
| `XEPLR_DB_CONNECTION` | for `attachConfig`, unless the above is set | Shared encrypted server login. |
| `ENCRYPTION_KEY` | for `attachConfig` | Decrypts the connection string. |
| `IMAP_HOST` / `IMAP_USER` / `IMAP_PASS` | for inbound email without `useCustomConnection` | Mailbox login. Each falls back to `SMTP_HOST` / `SMTP_USER` / `SMTP_PASS`. Missing → error with code `EMAIL_SYSTEM_NOT_CONFIGURED`. |
| `IMAP_PORT` | no | Default 993. |
| `IMAP_SECURE` | no | Default `true` (`1/true/yes/on`, `0/false/no/off`). |
| `IMAP_CONNECTION_TIMEOUT`, `IMAP_SOCKET_TIMEOUT` | no | Milliseconds, passed to `imapflow`. |
| `IMAP_TLS_REJECT_UNAUTHORIZED`, `IMAP_TLS_SERVERNAME` | no | TLS options. |

Outbound mail without `useCustomConnection` reads no variables here — it uses whatever `@xeplr/utils` / `@xeplr/email` were configured with.

## Routes, migrations, CLI

None published. The package has no HTTP routes (a host serves `list()`, e.g. `@xeplr/jobs` `GET /actions`), no migrations (the `import_meta` table is created by `@xeplr/db`'s config migrations) and no `bin`.

The repository has `scripts/upload-file.js` (not in the npm package) — a CLI that loads a CSV or Excel file into Postgres with `file-upload`; its header documents the flags (`--file`, `--table`, `--conn-name`, `--conn`, `--host`/`--port`/`--db`/`--user`/`--password`, `--encrypt-conn`).

## Read-only connections — for SQL you did not write

A report preview, a user's query, anything whose SQL text came from outside your own code: connect with `readOnly: true`.

```js
const pool = await driver.connect({ ...connection, readOnly: true })
await driver.query(pool, userSql, params)          // reads only
```

| Driver | What `readOnly` does |
|---|---|
| postgres | every `query` and `fetchStream` runs inside `BEGIN TRANSACTION READ ONLY`, always rolled back, over the **extended protocol** — one statement only, so `…; COMMIT; DROP TABLE t` is refused, and nothing inside can switch the transaction back to read-write |
| mysql | every connection the pool opens is set to `TRANSACTION READ ONLY`; `multipleStatements` stays off, so one statement per query |
| mssql | `readOnlyIntent` (routes to a readable secondary where one exists) — **not enforcement**: SQL Server runs whole batches and has no session read-only mode. Give such SQL a login with only `db_datareader` |
| duckdb | read-only unless `access: 'rw'`; inside `root` (the tenant's folder) only; reads no other file unless `trusted` (then only inside `root`) |

**Values are bound, never written into SQL.** On MySQL, `stringifyObjects` is always on, so an object or array passed as a value is compared as text instead of being expanded into `key = value` pairs. **Procedure parameter names** are written into the call (`@region = @p0`, `region => $1`) and must be plain names — letters, digits and `_`.

## Stopping a query — the stop reaches the database

A query nobody is waiting for must not keep running. Every driver's `query` and `fetchStream` take a stop signal and a time limit:

```js
const stop = new AbortController()
await driver.query(pool, sql, params, { signal: stop.signal, timeoutMs: 120000 })
for await (const row of driver.fetchStream(pool, { sql, params, signal: stop.signal, timeoutMs: 120000 })) { … }
stop.abort(new Error('Nobody is waiting for this'))   // cancels it IN THE DATABASE
```

- **A stop cancels the query in the database, not just our read.** A `GROUP BY` or `ORDER BY` is worked out in full before the first row comes back, so a stop that only ended our read loop left the database working, holding its CPU and a connection, until it finished.
- **The two errors:** `code: 'QUERY_STOPPED'`, whose message is the signal's reason; and `code: 'QUERY_TIMEOUT'`, "The database stopped this query after 2 minutes, its time limit…".
- **A signal that has already fired:** the query is never sent.
- **Neither option given:** the query runs exactly as before.

| Driver | How it is stopped | Time limit |
|---|---|---|
| postgres | `pg_cancel_backend(<the query's backend>)`, sent on a connection of its own, so a pool whose connections are all busy (often with the very queries being stopped) cannot block it. The stopped query's connection is destroyed, not reused | `statement_timeout`, enforced by Postgres even if this process dies. For `fetchStream` it applies to each FETCH. On a writable connection it is set for the query and reset after, without adding a transaction |
| duckdb | `interrupt()` on the query's own connection. A query still waiting for a free connection is let go before it runs | a timer that interrupts the same way |
| mssql | `request.cancel()`, an attention on the query's own connection | a timer that cancels the same way (SQL Server has no per-statement limit) |
| mysql | `KILL QUERY <thread id>`, sent on a connection of its own. The stopped query's connection is destroyed | a timer that kills the same way (`max_execution_time` covers SELECTs only, and MariaDB names it differently) |
| mongo | not yet | — |

The tests prove that the database itself let go: Postgres by `pg_stat_activity`, SQL Server by `sys.dm_exec_requests`, MySQL by the processlist, and DuckDB by its one connection answering at once (`test/drivers/stop.*.test.js`). The SQL Server and MySQL ones run when `MSSQL_*` and `MYSQL_*` are set.

## Rules the code enforces, and why

| rule | why |
|---|---|
| `runAction` never throws; every failure is a `failed` result. | Schedulers and workflow engines record the outcome instead of crashing on it. |
| Input is validated by `applySchema`, which **drops fields the schema does not declare**. That is why `connection` and `dbType` stay declared (as `system: true`) even when a host fills them. | Otherwise a resolved connection would be stripped on its way to `execute`. |
| A scalar given for an `array` field becomes a one-element array. Objects, `null`, `undefined` and `''` are left alone; JSON-looking strings are not parsed. | A bound reference such as `{params.email}` interpolates to a string; without this every array input was unbindable. |
| Peer dependencies are lazy: checked when an action runs with a given `dbType`, `format`, `sourceType` or email path. | A deployment installs only the drivers it uses. |
| Saved connection ids are for forms; literal credentials are for scripts. | Job inputs reach the browser and are copied into every run record, so a password there is everywhere. |
| `db-fetch` streams to disk by default; `streaming_mode: false` only for small reads. | Bounded memory at both ends for cross-engine replication. |
| **Half-open windows** (`from <= x < to`), no +1 second. | Consecutive windows meet exactly; closed windows move the boundary row twice. |
| `db-move` `upsert` without `primaryKeys` is refused, not downgraded to append. | A silent append is a duplicate every run, found a week later. |
| A **staged** load touches its target only in one transaction at the end, and keeps no unique index. | Undoing a stopped load must cost what it wrote, not a rebuild of the table it was adding to; and a DELETE through a damaged DuckDB index invalidates the database. |
| `replace` truncates before reading; on failure the target stays empty. | Accepted trade against keeping a second copy of the data. |
| A procedure call with a window but no `fromParam`/`toParam` is refused (`db-procedure`, and the shared builder `db-move` uses). | A procedure cannot be filtered from outside; dropping the window would reprocess its whole history every run while reporting success. |
| `db-move` uses the source table's declared types for `mode: 'table'`. | Inference is lossy: Postgres `numeric` arrives as a string and would create a TEXT column; an all-null sample becomes text; `'007'` loses its zeros. |
| Target types win over source types; a source column missing from an existing target **fails** the upload. | The existing table is authoritative; the fix is an explicit ALTER. |
| Batch size is capped by the driver's parameter limit (Postgres 30,000, MySQL 60,000, SQL Server 2,000). | Protocol limits: 65,535 params in Postgres; 2,100 params and 1,000 rows per statement in SQL Server. |
| **Rollback is refused for a movement that used `primaryKeys`.** | Upsert stamps the movement id on rows it only updated, so deleting by it would remove rows that already existed. |
| Movement logs carry identifiers, counts, SQL and the error text — never parameter values or row contents; a failed batch shows one row's primary key, not its data. | Logs are copied into tickets and chats. |
| **A DuckDB file opens only inside its `root` (default: the tenant's folder), with external access off and the configuration locked; `trusted` lets the caller's own SQL reach files inside `root` only.** | DuckDB reads any file the server can (`read_csv`, `glob`, `ATTACH`): a path or a query from one company must not reach another company's folder. |
| DuckDB opens **read-only unless the call says `access: 'rw'`**; no environment variable can grant write. A file already open read-only in the process refuses a write. Opening waits on the lock (`openTimeoutMs`, default 60 s). | One read-write process locks every other process out, even readers. Write access belongs at the call site that writes. |
| **Every DuckDB value comes out plain**, from `query` and `fetchStream` alike: a number, text, boolean, `Date`, array or object, never a BigInt or a DuckDB wrapper object. DECIMAL is a number; DATE and TIMESTAMP are `Date`s; a whole number too big to hold exactly (beyond ±9,007,199,254,740,991) is **text**, never rounded; lists, structs and maps are arrays and objects; TIME, INTERVAL, UUID and any other type are text. `fetchStream` has DuckDB do the conversion inside its engine by wrapping the query (about +3% on a million rows); a query with nothing to convert runs as given. | A streamed read used to hand DECIMAL and TIMESTAMP back as wrapper objects with a BigInt inside, and the first `JSON.stringify` downstream failed with "Do not know how to serialize a BigInt". Text for huge numbers is what the Postgres, MySQL and SQL Server drivers already return. |
| **DuckDB works in UTC** (`TimeZone = 'UTC'` on every instance). A timestamp without a zone is read with its digits in the `Date`'s UTC fields; one with a zone keeps its exact instant. | Left to the machine's zone, `date_trunc('month', …)` of 1 Aug 00:00 UTC on a server in India was 31 Jul 18:30, so August was labelled July, and a filter "to 31 Aug" ended at 30 Aug 18:30. |
| `meta-store-knex` requires `service` and `applicationId`, and scopes every statement by `applicationId`. | `import_meta` is shared by every app; unattributed rows, or a rollback decided from another app's row, are worse than refusing. |
| Mail filenames are sanitised (`[^\w.-]` → `_`, all-dot names → `attachment`, max 180 chars) and prefixed with a random id. | Attachment names come from the sender and could escape the output directory; common names collide. |
| The system mail sender refuses `text`, `bcc`, `from`, `replyTo` rather than dropping them. | A silently lost bcc is a compliance problem found a year later. |
| `email-send` returns both `accepted` and `rejected`. | SMTP accepts per recipient; a "success" can drop half of them. |

## Dev-only overrides

`package.json` overrides `@azure/msal-node` to `^7.1.0` for this repo's own install. `mssql` (a dev dependency here, for the SQL Server driver tests) pulls it in through `tedious` → `@azure/identity`, which still asks for `^6` — and every 6.x has GHSA-xcx6-jx8p-x3h5 (high). Overrides apply only to this repo's own install; an app using `@xeplr/actions` resolves its own `mssql` and should add the same override until `@azure/identity` moves to msal-node 7. Remove it once it does.

## Tests

```sh
npm test                                   # every folder of test/, one file at a time
PG_HOST=localhost PG_USER=$USER npm test   # the same, with the Postgres suites running
node --test test/uploader/reconcile.test.js
```

**Databases come from the environment, never from code** (`test/helpers/databases.js`):

| database | settings | default port |
|---|---|---|
| Postgres | `PG_HOST` `PG_PORT` `PG_USER` `PG_PASSWORD` | 5432 |
| MySQL | `MYSQL_HOST` `MYSQL_PORT` `MYSQL_USER` `MYSQL_PASSWORD` | 3306 |
| SQL Server | `MSSQL_HOST` `MSSQL_PORT` `MSSQL_USER` `MSSQL_PASSWORD` | 1433 |

- **No `*_HOST`:** that database's tests are **skipped**, and each says which settings run it.
- **`*_HOST` set:** they run, and a login the database refuses **fails** them. A configured run never passes by not connecting.
- **A data root and an application per test process** (`--require ./test/setup-data-dir.cjs`, in `npm test`, CI, and the gate through `@flags` on `test/data-dir.test.js`), as an app has at boot. `test/data-dir.test.js` registers tenants: two companies with the same names, each refused the other's files by full path, `../`, a link and a move; `*` and no tenant; email attachments, db-push and a local upload.
- **Parquet** (`test/formats/parquet.test.js`): parts written and read back by DuckDB's own Parquet reader — 300,000 rows in parts, declared and inferred types (a column empty at first waiting for its values), a bad value and a stray column refused, a stop leaving nothing, `export-table` and `file-upload`. `test/builtins/parquet-pg.test.js` takes a real Postgres table through `db-fetch` → Parquet → `db-push` and checks the new table's types and every row.
- **One file at a time** (`--test-concurrency=1`): the database suites share the `xeplr_actions_test` database and race to create it when run side by side.
- **Why:** these files used to carry a fixed host, port and password each (Postgres on `:5435`). On any other machine they all failed, so the pre-commit gate and CI ran only `test/*.test.js` and never this package's sub-folders. That is how `data-operation` shipped returning no rows (fixed in 1.4.2).

**The service readers** (`test/builtins/connectors.live.test.js`) run against the real Shopify, Google and Meta, into Postgres, only when given a **test** account: `SHOPIFY_TEST_SHOP` + (`SHOPIFY_TEST_CLIENT_ID` and `SHOPIFY_TEST_CLIENT_SECRET`, or `SHOPIFY_TEST_TOKEN`); `GOOGLE_TEST_SA_KEY_FILE` + `GOOGLE_TEST_SHEET` (+ `GOOGLE_TEST_TAB`); `META_TEST_TOKEN` + `META_TEST_AD_ACCOUNT` + `META_TEST_API_VERSION`. Unset: skipped, naming them. Their own logic (report text, ranges, headers, dates, Meta's lists, the row limit, the signed Google request) is `test/builtins/connectors.test.js`, which always runs.

Every database test reads these same settings (`test/helpers/databases.js`): none set = skipped, saying which; set and refused = failed. CI runs a real Postgres (`.github/workflows/ci.yml`), so MySQL, SQL Server, SFTP and Redis suites run on every pull request too; only the live Shopify, Google Sheets and Meta tests need real accounts. `test/dates-across-zones.test.js` still skips a database it cannot reach. `test/db-move.live.js` runs against a developer's own `.env` path and is not part of `npm test`.

## License

MIT
