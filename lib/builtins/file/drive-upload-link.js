// A LINK ONE FILE CAN BE SENT TO, straight into a Google Drive folder — a
// browser's recorder sends its video with it, a partner's system its export.
// The server opens Google's resumable upload with the saved connection's
// sign-in and hands out only the address; the bytes never pass through it.
// The Drive twin of s3-upload-link.
//
// Both kinds of Drive connection, told apart by what they hold:
//   { key, folder }                                   a service account and a
//     shared-drive folder (drive-upload's connection);
//   { clientId, clientSecret, refreshToken, folder?, folderName? }
//     "Sign in with Google" into a person's My Drive (drive-personal-upload's).
// The session is opened by that action's own `openSession`, so the folder,
// the sign-in and every refusal are the same as when the server uploads.
//
// The address IS the permission: whoever holds it may send that ONE file,
// nothing else — it cannot list, read or delete anything in the Drive. Google
// keeps it for a week (its rule, not ours); once the file is complete the
// address only answers with that file and changes nothing.
//
// A BROWSER needs `origin`, the address of the page that will send (e.g.
// https://intervw.xeplr.com): Google answers that page's CORS only when the
// session was opened with it. Without it the file still arrives, but the
// browser may not read Google's answer and believes it failed.
//
// After the upload: `fileNamed(connection, name)` (exported here) finds the
// file in the folder — its id and link — so the server records what Google
// says, not what the browser claims.
//
// No peer deps: Node's fetch.

var driveUpload = require('./drive-upload');
var drivePersonalUpload = require('./drive-personal-upload');

/** How long Google keeps a resumable session (its rule). */
var SESSION_MS = 7 * 24 * 60 * 60 * 1000;

function refuse(message, code) {
  var err = new Error(message);
  err.code = code;
  return err;
}

/** The Drive action whose connection this is: a service account's key, or a Google sign-in. */
function kindOf(conn) {
  var c = conn || {};
  if (c.key) return driveUpload;
  if (c.clientId || c.refreshToken) return drivePersonalUpload;
  throw refuse('drive-upload-link: the connection is not a Google Drive one: it needs a service account key and a folder, or "Sign in with Google".', 'CONNECTION_INVALID');
}

/** The page's address (scheme://host[:port]), or '' when none is given. */
function originOf(value) {
  var s = String(value || '').trim();
  if (!s) return '';
  var u;
  try { u = new URL(s); } catch (_) { u = null; }
  if (!u || (u.protocol !== 'https:' && u.protocol !== 'http:')) {
    throw refuse('drive-upload-link: origin "' + s + '" is not a web address like https://app.example.com.', 'ORIGIN_INVALID');
  }
  return u.origin;
}

/** The file's name in Drive: no folders in it, at most 255 characters. */
function nameOf(value) {
  var n = String(value || '').trim().replace(/[\\/]+/g, '_').slice(0, 255);
  if (!n) throw refuse('drive-upload-link: the file needs a name, e.g. interview.webm.', 'NAME_MISSING');
  return n;
}

function bytesOf(value) {
  if (value == null || value === '') return null;
  var b = Number(value);
  if (!Number.isInteger(b) || b < 0) throw refuse('drive-upload-link: bytes must be a whole number of bytes.', 'BYTES_INVALID');
  return b;
}

/** The file of this name in the connection's folder, once it has arrived: { id, name, bytes, webViewLink } | null. */
function fileNamed(conn, name, opts) {
  return kindOf(conn).findFile(conn, name, opts);
}

module.exports = {
  name: 'drive-upload-link',
  // Opening a session writes nothing, but the address is a permission: not previewed.
  example: { name: 'interview.webm', folder: '1FolderIdInMyDrive', method: 'PUT', url: 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=…', headers: { 'content-type': 'video/webm' }, bytes: null, expiresAt: '2026-12-25T09:00:00.000Z' },
  description: 'Make an address that sends one file straight into a Google Drive folder with an HTTP PUT (no sign-in; send it the content-type header given). Give origin when a browser page sends it. Whoever holds the address may send that one file, nothing else. Returns { name, folder, method, url, headers, bytes, expiresAt }.',
  requires: [],

  inputSchema: [
    { name: 'connection', type: 'object', required: true, order: 1, system: true,
      description: '{ key, folder } (a service account and a shared-drive folder) or { clientId, clientSecret, refreshToken, folder?, folderName? } (Sign in with Google) — a saved connection (connectionInfoId), resolved by the host.' },
    { name: 'name', type: 'string', required: true, order: 2,
      description: 'The file\'s name in Drive, e.g. interview.webm. Slashes become _.' },
    { name: 'contentType', type: 'string', order: 3,
      description: 'The type the sender sends, e.g. video/webm. Default: application/octet-stream.' },
    { name: 'origin', type: 'string', order: 4,
      description: 'The address of the web page that will send the file, e.g. https://app.example.com. Needed when a browser sends it.' },
    { name: 'bytes', type: 'number', order: 5, group: 'Link options',
      description: 'Only a file of exactly this many bytes is taken. Default: any size.' }
  ],
  outputSchema: [
    { name: 'name', type: 'string' }, { name: 'folder', type: 'string' }, { name: 'method', type: 'string' },
    { name: 'url', type: 'string' }, { name: 'headers', type: 'object' }, { name: 'bytes', type: 'number' },
    { name: 'expiresAt', type: 'string' }
  ],

  execute: async function(ctx) {
    var input = ctx.input || {};
    var system = ctx.system || {};
    var kind = kindOf(input.connection);
    var name = nameOf(input.name);
    var origin = originOf(input.origin);
    var bytes = bytesOf(input.bytes);
    var contentType = String(input.contentType || '').trim() || 'application/octet-stream';
    var opened = await kind.openSession(input.connection, { name: name, contentType: contentType, bytes: bytes, origin: origin }, { signal: system.signal });
    return {
      name: name,
      folder: opened.folder,
      method: 'PUT',
      url: opened.url,
      headers: { 'content-type': contentType },
      bytes: bytes,
      expiresAt: new Date(Date.now() + SESSION_MS).toISOString()
    };
  },

  // For a host: after the upload, the file Google made (id, link), by its name.
  fileNamed: fileNamed,
  // For tests.
  _kindOf: kindOf,
  _originOf: originOf
};
