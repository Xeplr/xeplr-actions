// drive-upload action — one file from this company's data folder to a folder
// of a Google Workspace SHARED DRIVE.
//
// Sign-in: the key file Google gives a service account (signIn.js `jwt`, the
// same sign-in as the Google Sheets reader; tokens kept like every other).
// A service account has NO storage of its own, so it can only write into a
// shared drive it is a member of (Content manager) — a folder in someone's
// My Drive refuses ("storageQuotaExceeded"), and the step says so.
//
// Google's RESUMABLE upload, in 8 MB pieces (a multiple of 256 KiB, as Google
// requires), so a file of any size needs one piece of memory. A piece that
// fails on a dropped connection or a 5xx is tried again from where Google
// says it got to (a `bytes */<size>` probe), never from the start.
//
// The connection: { key, folder, endpoint? } — `key` the key file (JSON text
// or object), `folder` the folder's id or link. `endpoint` (default
// https://www.googleapis.com) only for a stand-in in tests. A saved connection
// (connectionInfoId) the host resolves; never typed into a step.
//
// No peer deps: Node's fetch and crypto.

var fs = require('fs');
var path = require('path');
var dataDir = require('../../dataDir');
var signIn = require('../../signIn');

var SCOPE = 'https://www.googleapis.com/auth/drive';
var ENDPOINT = 'https://www.googleapis.com';
var PIECE = 8 * 1024 * 1024;
var RETRIES = 5;
var FOLDER_MIME = 'application/vnd.google-apps.folder';

function refuse(message, code, extra) {
  var err = new Error(message);
  err.code = code;
  if (extra) Object.assign(err, extra);
  return err;
}

/** The key file as an object; refused when it is not a service account's. */
function keyOf(value) {
  var key = value;
  if (typeof key === 'string') {
    try { key = JSON.parse(key); } catch (_) { key = null; }
  }
  if (!key || typeof key !== 'object' || key.type !== 'service_account' || !key.client_email || !key.private_key) {
    throw refuse('drive-upload: the connection\'s key is not a service account key file (Google Cloud → Service accounts → Keys → Add key → JSON).', 'KEY_INVALID');
  }
  return key;
}

/** A folder's id from its link (…/folders/<id>, ?id=<id>) or the id itself. */
function folderIdOf(value) {
  var s = String(value || '').trim();
  var m = /\/folders\/([A-Za-z0-9_-]+)/.exec(s) || /[?&]id=([A-Za-z0-9_-]+)/.exec(s);
  if (m) return m[1];
  if (/^[A-Za-z0-9_-]{10,}$/.test(s)) return s;
  throw refuse('drive-upload: the connection\'s folder is not a folder link (https://drive.google.com/drive/folders/…) or id.', 'FOLDER_INVALID');
}

/** A name for the file in Drive: `name` as given, else the file's own; no folders in it. */
function nameFor(input, file) {
  var n = String(input.name || '').trim() || path.basename(file);
  return n.replace(/[\\/]+/g, '_').slice(0, 255);
}

function endpointOf(conn) {
  return String(conn.endpoint || ENDPOINT).replace(/\/+$/, '');
}

/** An access token for the key (kept by signIn until it runs out). */
async function tokenOf(key, opts) {
  var def = signIn.fromConnection({ auth: { type: 'serviceAccount', key: key, scope: SCOPE } });
  var got = await signIn.tokenFor(def, opts);
  return got.token;
}

function sleep(ms, signal) {
  return new Promise(function(resolve, reject) {
    var t = setTimeout(done, ms);
    if (t.unref) t.unref();
    function done() { if (signal) signal.removeEventListener('abort', stop); resolve(); }
    function stop() { clearTimeout(t); reject(refuse('drive-upload: stopped.', 'STOPPED')); }
    if (signal) {
      if (signal.aborted) return stop();
      signal.addEventListener('abort', stop, { once: true });
    }
  });
}

async function googleError(res, what) {
  var body = await res.json().catch(function() { return {}; });
  var e = (body && body.error) || {};
  var reason = e.errors && e.errors[0] && e.errors[0].reason;
  if (reason === 'storageQuotaExceeded') {
    return refuse('drive-upload: Google Drive refused — the folder is not in a shared drive, and a service account has no storage of its own. Use a folder in a shared drive.', 'NOT_SHARED_DRIVE', { status: res.status });
  }
  if (res.status === 404) {
    return refuse('drive-upload: the service account cannot see that folder. Add it to the shared drive as Content manager.', 'FOLDER_NOT_FOUND', { status: 404 });
  }
  if (res.status === 403) {
    return refuse('drive-upload: Google refused (403' + (e.message ? ': ' + e.message : '') + '). Turn on the Google Drive API for the key\'s project, and make the service account Content manager of the shared drive.', 'DRIVE_REFUSED', { status: 403 });
  }
  return refuse('drive-upload: Google Drive refused ' + what + ' (' + res.status + (e.message ? ': ' + e.message : '') + ').', 'DRIVE_REFUSED', { status: res.status });
}

/** Where Google got to: the next byte it wants, or the finished file. */
async function probe(session, size, signal) {
  var res = await fetch(session, { method: 'PUT', headers: { 'content-range': 'bytes */' + size }, signal: signal });
  if (res.status === 200 || res.status === 201) return { done: await res.json() };
  if (res.status === 308) {
    var range = res.headers.get('range');
    return { next: range ? Number(range.split('-')[1]) + 1 : 0 };
  }
  throw await googleError(res, 'the upload');
}

/**
 * Check a connection without writing: signs in, opens the folder, says whether
 * files can go there. For a host's connection type `test`.
 * @returns {Promise<string>} what it found, in words
 */
async function checkFolder(conn, opts) {
  var o = opts || {};
  var key = keyOf(conn.key);
  var folder = folderIdOf(conn.folder);
  var token = await tokenOf(key, o);
  var res = await fetch(endpointOf(conn) + '/drive/v3/files/' + encodeURIComponent(folder) +
    '?supportsAllDrives=true&fields=id,name,mimeType,driveId,capabilities(canAddChildren)',
    { headers: { authorization: 'Bearer ' + token }, signal: o.signal });
  if (!res.ok) throw await googleError(res, 'the folder');
  var f = await res.json();
  if (f.mimeType && f.mimeType !== FOLDER_MIME) throw refuse('"' + (f.name || folder) + '" is a file, not a folder.', 'NOT_A_FOLDER');
  if (!f.driveId) throw refuse('"' + (f.name || 'The folder') + '" is in someone\'s My Drive. A service account cannot store files there — use a folder in a shared drive.', 'NOT_SHARED_DRIVE');
  if (f.capabilities && f.capabilities.canAddChildren === false) throw refuse('Signed in as ' + key.client_email + ', but it may not add files to "' + f.name + '". Make it Content manager of the shared drive.', 'DRIVE_REFUSED');
  return 'Signed in as ' + key.client_email + ' and can save files in "' + f.name + '".';
}

/**
 * Open Google's resumable upload for one file in the connection's folder and
 * give its address. Whoever holds the address may send that one file (a PUT,
 * no sign-in) — this action from the server, or a browser (drive-upload-link).
 * Google answers a browser page's CORS only when `origin` names that page.
 * spec: { name, contentType?, bytes?, origin? } → { url, folder, name }
 */
async function openSession(conn, spec, opts) {
  var o = opts || {};
  var s = spec || {};
  var c = conn || {};
  var key = keyOf(c.key);
  var folder = folderIdOf(c.folder);
  var token = await tokenOf(key, o);
  var headers = {
    authorization: 'Bearer ' + token,
    'content-type': 'application/json; charset=UTF-8',
    'x-upload-content-type': s.contentType || 'application/octet-stream'
  };
  if (s.bytes != null) headers['x-upload-content-length'] = String(s.bytes);
  if (s.origin) headers.origin = s.origin;
  var start = await fetch(endpointOf(c) + '/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true&fields=id,name,webViewLink', {
    method: 'POST',
    headers: headers,
    body: JSON.stringify({ name: s.name, parents: [folder] }),
    signal: o.signal
  });
  if (!start.ok) throw await googleError(start, 'the upload');
  var url = start.headers.get('location');
  if (!url) throw refuse('drive-upload: Google Drive gave no upload address.', 'DRIVE_REFUSED');
  return { url: url, folder: folder, name: s.name };
}

/**
 * The newest file of this name in the connection's folder, or null: how the
 * server learns that a file sent with a link arrived, and its id.
 * → { id, name, bytes, webViewLink } | null
 */
async function findFile(conn, name, opts) {
  var o = opts || {};
  var c = conn || {};
  var key = keyOf(c.key);
  var folder = folderIdOf(c.folder);
  var token = await tokenOf(key, o);
  var q = "name='" + String(name || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "' and '" + folder + "' in parents and trashed=false";
  var res = await fetch(endpointOf(c) + '/drive/v3/files?q=' + encodeURIComponent(q) +
    '&supportsAllDrives=true&includeItemsFromAllDrives=true&orderBy=createdTime%20desc&pageSize=1&fields=files(id,name,size,webViewLink)',
    { headers: { authorization: 'Bearer ' + token }, signal: o.signal });
  if (!res.ok) throw await googleError(res, 'the file');
  var f = ((await res.json()).files || [])[0];
  return f ? { id: f.id, name: f.name, bytes: f.size == null ? null : Number(f.size), webViewLink: f.webViewLink || null } : null;
}

module.exports = {
  name: 'drive-upload',
  // It writes, so it is never previewed.
  example: { id: '1AbCdEfGhIjKlMnOpQrStUvWxYz', name: 'shop-2026-11-13T02-00-05.dump', folder: '0AFolderIdInASharedDrive', bytes: 104857600, webViewLink: 'https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/view', deleted: false },
  description: 'Upload one file from this company\'s data folder to a folder of a Google Workspace shared drive, with a service account key; resumable, in pieces. Returns { id, name, folder, bytes, webViewLink, deleted }.',
  requires: [],

  inputSchema: [
    { name: 'connection', type: 'object', required: true, order: 1,
      description: '{ key, folder } — a service account key file and a shared-drive folder (id or link); a saved connection (connectionInfoId), resolved by the host.' },
    { name: 'filePath', type: 'string', required: true, order: 2,
      description: 'The file, in this company\'s data folder, e.g. {steps.dump.filePath}.' },
    { name: 'name', type: 'string', order: 3,
      description: 'The file\'s name in Drive. Default: its own name.' },
    { name: 'deleteAfter', type: 'boolean', default: false, order: 4,
      description: 'Delete the local file once it is uploaded.' },
    { name: 'contentType', type: 'string', order: 5, group: 'Upload options',
      description: 'Default: application/octet-stream.' }
  ],
  outputSchema: [
    { name: 'id', type: 'string' }, { name: 'name', type: 'string' }, { name: 'folder', type: 'string' },
    { name: 'bytes', type: 'number' }, { name: 'webViewLink', type: 'string' }, { name: 'deleted', type: 'boolean' }
  ],

  execute: async function(ctx) {
    var input = ctx.input || {};
    var system = ctx.system || {};
    var signal = system.signal;
    var conn = input.connection || {};
    var key = keyOf(conn.key);
    var folder = folderIdOf(conn.folder);
    var file = dataDir.resolve(input.filePath, 'The file to upload');
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw refuse('drive-upload: "' + input.filePath + '" is not a file that exists.', 'FILE_NOT_FOUND');
    var size = fs.statSync(file).size;
    var name = nameFor(input, file);

    // The session is opened by openSession (also drive-upload-link's), then the pieces go from here.
    var session = (await openSession(conn, { name: name, contentType: input.contentType, bytes: size }, { signal: signal })).url;

    var made = null;
    var fd = fs.openSync(file, 'r');
    try {
      var sent = 0;
      while (!made) {
        var end = Math.min(sent + PIECE, size);
        var piece = Buffer.alloc(end - sent);
        if (piece.length) fs.readSync(fd, piece, 0, piece.length, sent);
        var res = null;
        try {
          res = await fetch(session, {
            method: 'PUT',
            headers: { 'content-range': size === 0 ? 'bytes */0' : 'bytes ' + sent + '-' + (end - 1) + '/' + size },
            body: piece,
            signal: signal
          });
        } catch (err) {
          if (signal && signal.aborted) throw err;
          res = null;
        }
        if (res && (res.status === 200 || res.status === 201)) { made = await res.json(); break; }
        if (res && res.status === 308) {
          var got = res.headers.get('range');
          sent = got ? Number(got.split('-')[1]) + 1 : 0;
          if (system.onProgress) system.onProgress({ bytes: sent });
          continue;
        }
        if (res && res.status < 500) throw await googleError(res, 'a piece of the file');
        // A dropped connection or a 5xx: wait, ask Google where it got to, go on from there.
        var resumed = false;
        for (var attempt = 0; attempt < RETRIES && !resumed; attempt++) {
          await sleep(Math.min(30000, 1000 * Math.pow(2, attempt)), signal);
          var at = await probe(session, size, signal).catch(function(e) { if (signal && signal.aborted) throw e; return e.status && e.status < 500 ? Promise.reject(e) : null; });
          if (at && at.done) { made = at.done; resumed = true; }
          else if (at) { sent = at.next; resumed = true; }
        }
        if (!resumed) throw refuse('drive-upload: Google Drive stopped answering while the file was being sent.', 'DRIVE_UNREACHABLE', { transient: true });
      }
    } finally {
      fs.closeSync(fd);
    }
    if (system.onProgress) system.onProgress({ bytes: size });

    var deleted = false;
    if (input.deleteAfter === true) {
      fs.unlinkSync(file);
      deleted = true;
    }
    return { id: made.id || null, name: made.name || name, folder: folder, bytes: size, webViewLink: made.webViewLink || null, deleted: deleted };
  },

  // For a host's connection type: check a connection without writing.
  checkFolder: checkFolder,
  // For drive-upload-link (and a host): open a session, find a sent file.
  openSession: openSession,
  findFile: findFile,
  folderIdOf: folderIdOf,
  SCOPE: SCOPE,
  PIECE: PIECE,
  // For tests.
  _keyOf: keyOf,
  _nameFor: nameFor
};
