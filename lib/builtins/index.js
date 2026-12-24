// Built-in actions bundled with @xeplr/actions.
// Each entry is a module — registerAction(mod) picks up the name from mod.name.
// Placeholders throw at register/run time until specced.
//
// Streaming convention (uniform across db/ and file/ actions):
//   - Inputs may include `streaming_mode: boolean` (default false).
//   - When true, reads write to a temp file (rotating NDJSON for db rows,
//     raw for files) and return { filePath | dirPath, format, bytes, ... }
//     in the output.
//   - When false, data stays inline in output.rows / output.content.
//   - Writes may accept EITHER `rows: []` OR a spooled `filePath`/`dirPath`.
//   - Files: inside the tenant's own folder under XEPLR_DATA_DIR (lib/dataDir.js); temp in its tmp/.
//
// Uploader primitive (lib/uploader/) handles DDL, type inference, TZ, batch
// bisection, and error-table routing. The DB actions here compose it with
// the appropriate driver.

module.exports = {
  // Generic actions (no runtime-config dependency)
  httpRequest:  require('./http-request'),
  // Sign in to an API once; the token for the next http-request steps (lib/signIn.js).
  getAccessToken: require('./get-access-token'),
  // The step between steps: from what one step got, make what the next needs.
  dataOperation: require('./data-operation'),
  // A service's data into a table, page by page, through a saved API
  // connection (lib/apiCall.js) and the shared target (uploader/toTable.js).
  shopifyAnalytics: require('./connectors/shopify-analytics'),
  googleSheets:     require('./connectors/google-sheets'),
  metaAds:          require('./connectors/meta-ads'),
  googleAnalytics:  require('./connectors/google-analytics'),
  spawnProgram: require('./spawn-program'),
  sendEmail:    require('./send-email'),
  emailResults: require('./email-results'),
  // A notification on people's devices (Web Push) — peer @xeplr/push.
  pushSend:     require('./push-send'),
  // A Slack message from the Slack designer, filled with data, posted by a
  // bot or a webhook — peers @xeplr/ui-factory (model) and @xeplr/utils.
  slackSend:    require('./slack-send'),
  // A designed message (text or Slack), filled with data, posted by the
  // sender each line names — senders are plugins (lib/notify registerSender).
  notify:       require('./notify'),
  // The first sender: Slack, by bot or webhook. register() it with notify.
  notifySlack:  require('./notify-slack'),
  // An email through this app's own mail service, and another system's API.
  notifyEmail:  require('./notify-email'),
  notifyApi:    require('./notify-api'),
  // Hands the whole call to an action the app registered for calls (event 'call').
  notifyAction: require('./notify-action'),
  // One call → one row in a table of a saved database connection (add, or update by key).
  notifyDatabase: require('./notify-database'),
  // A WhatsApp message from the business number (Meta's Cloud API).
  notifyWhatsapp: require('./notify-whatsapp'),

  // DB actions — factory-shaped (call fileUpload({ metaKnex }) to get a
  // registerable module) so the Knex handle for the meta store binds at
  // configuration time, not runtime.
  dbFetch:      require('./db/fetch'),
  dbPush:       require('./db/push'),
  dbQuery:      require('./db/query'),
  // CALLING a procedure, as opposed to moving what it returns. db-move can
  // still read from one (mode: 'procedure') and both build the statement with
  // drivers/db/procedure.js, so there is one answer to "how is a procedure
  // called" rather than one per caller.
  dbProcedure:  require('./db/procedure'),
  // One window of rows, source DB to target DB, in a single streamed pass —
  // fetchStream piped straight into upload() rather than staged through an
  // NDJSON file the way dbFetch → dbPush does. See db/move.js.
  dbMove:       require('./db/move'),
  // One movement from ANY kind of source — database (handed to db-move),
  // files, Google Sheets, Shopify, Meta Ads — through the same write half.
  // See move.js and lib/move/.
  move:         require('./move'),
  // A whole database to one backup file, by its own dump program (pg_dump,
  // mysqldump) — run with an argument list, never a shell. See db/dump.js.
  dbDump:       require('./db/dump'),

  // DB introspection — list tables/views/procedures, or one table's columns.
  dbListTables:     require('./db/list-tables'),
  dbListViews:      require('./db/list-views'),
  dbListProcedures: require('./db/list-procedures'),
  dbListColumns:    require('./db/list-columns'),
  // The foreign keys between a schema's tables, composite ones in key order.
  dbListForeignKeys: require('./db/list-foreign-keys'),
  // The whole database's structure — tables, columns, types, keys, comments,
  // foreign keys — in a few catalogue reads. What a schema digest is built from.
  dbDescribe: require('./db/describe'),

  // File actions — factory-shaped for the same reason (meta store binding).
  fileUpload:   require('./file/upload'),
  fileMove:     require('./file/move'),
  fileDelete:   require('./file/delete'),
  fileList:     require('./file/list'),
  fileRead:     require('./file/read'),
  // One file to an S3 bucket, in parts, write-only. Peers: @aws-sdk/client-s3
  // and @aws-sdk/lib-storage — optional, lazy-required.
  s3Upload:     require('./file/s3-upload'),
  // Signed links straight to / from an S3 bucket (lib/s3/presign.js): a
  // workflow hands one on; the bytes never pass through the server. Peers:
  // @aws-sdk/client-s3 and @aws-sdk/s3-request-presigner — optional, lazy.
  s3UploadLink:   require('./file/s3-upload-link'),
  s3DownloadLink: require('./file/s3-download-link'),
  // One file to a folder of a Google Workspace shared drive (service account
  // key), resumable, in pieces. No peers: Node's fetch and crypto.
  driveUpload:  require('./file/drive-upload'),
  // One file to a folder in a person's own My Drive, signed in with Google
  // (OAuth refresh token, scope drive.file — a personal Gmail works, no key
  // file, no shared drive); private, resumable, in pieces. No peers.
  drivePersonalUpload: require('./file/drive-personal-upload'),
  // An address one file is sent to straight into a Drive folder (either kind
  // of Drive connection) — the Drive twin of s3UploadLink; a browser gives its
  // page's origin. The bytes never pass through the server.
  driveUploadLink: require('./file/drive-upload-link'),
  videoCompress: require('./file/video-compress'),
  // A folder of the tenant's own data folder to one .tar.gz backup file (tar,
  // no shell; its backups/ and tmp/ always left out).
  folderArchive: require('./file/archive'),

  // Email actions. Inbound routes to getInboundProvider(input.emailType)
  // (imap today), outbound to getOutboundProvider (smtp) — see
  // lib/drivers/email/. Peer deps (imapflow, mailparser, nodemailer) are all
  // optional and lazy-required, so requiring this file never pulls them in.
  //
  // MESSAGE IDS ARE FOLDER-SCOPED. Every message-addressed action takes a
  // `folder`, and a move CHANGES the id — so within one workflow, do the
  // downloads and deletes first and move the message last.
  emailRead:                require('./email/read'),
  emailMove:                require('./email/move'),
  emailDelete:              require('./email/delete'),
  emailDownloadEmail:       require('./email/download-email'),
  emailDownloadAttachments: require('./email/download-attachments'),

  // Export — rows to CSV / Excel / PDF, and placed blocks to a PDF. The rows
  // arrive already presented (columns, headings, raw values and display
  // text); see export/table.js. Peers: fflate (xlsx), pdfkit and
  // dejavu-fonts-ttf (pdf) — optional, required only by the format used.
  exportTable:              require('./export/table'),
  exportPages:              require('./export/pages')
};
