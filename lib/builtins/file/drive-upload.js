// drive-upload action — one file from this company's data folder to Google
// Drive, in one of two ways:
//
// 1. A SERVICE ACCOUNT into a Google Workspace SHARED DRIVE. Sign-in: the key
//    file Google gives a service account (signIn.js `jwt`, the same sign-in as
//    the Google Sheets reader; tokens kept like every other). A service
//    account has NO storage of its own, so it can only write into a shared
//    drive it is a member of (Content manager) — a folder in someone's My
//    Drive refuses ("storageQuotaExceeded"), and the step says so.
//
// 2. A PERSON'S OWN DRIVE (a Gmail account works): they signed in once in the
//    browser (@xeplr/connections' "Sign in with Google"), and the refresh token
//    it gave signs in each time (signIn.js `oauth2-refresh`). That sign-in asks
//    only for `drive.file`: the app sees nothing of theirs but what it made
//    itself. So it cannot be handed one of their folders — it makes its own,
//    `folderName` in their My Drive, the first time, and finds it after (they
//    may move or share it; it stays the app's).
//
// Google's RESUMABLE upload, in 8 MB pieces (a multiple of 256 KiB, as Google
// requires), so a file of any size needs one piece of memory. A piece that
// fails on a dropped connection or a 5xx is tried again from where Google
// says it got to (a `bytes */<size>` probe), never from the start.
//
// The connection — a saved one (connectionInfoId) the host resolves; never
// typed into a step:
//   1. { key, folder }  `key` the key file (JSON text or object), `folder` the
//      folder's id or link.
//   2. { account: { refreshToken, clientId, clientSecret, tokenUrl?, email? },
//      folderName? }  the person's sign-in (their app's Google OAuth client);
//      `folderName` the app's folder in their My Drive (default "Uploads").
//      `folder` (an id) may be given instead, for a folder the app made.
// `endpoint` (default https://www.googleapis.com) only for a stand-in in
// tests, as is `account.tokenUrl` (default Google's).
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
var TOKEN_URL = 'https://oauth2.googleapis.com/token';
var FOLDER_NAME = 'Uploads';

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

/** A person's sign-in, checked: { refreshToken, clientId, clientSecret, tokenUrl, email }. */
function accountOf(value) {
  var a = value && typeof value === 'object' ? value : null;
  if (!a || !a.refreshToken) throw refuse('drive-upload: the connection has not been signed in to Google. Open it and sign in again.', 'NOT_SIGNED_IN');
  if (!a.clientId || !a.clientSecret) throw refuse('drive-upload: the app\'s Google sign-in is not set up (no OAuth client id and secret on the connection).', 'SIGN_IN_NOT_SET_UP');
  return a;
}

/** Which of the two ways a connection is: { personal, who, signIn definition }. */
function loginOf(conn) {
  if (conn && conn.account) {
    var a = accountOf(conn.account);
    return {
      personal: true,
      who: a.email || 'the Google account',
      def: { kind: 'oauth2-refresh', url: a.tokenUrl || TOKEN_URL, clientId: a.clientId, clientSecret: a.clientSecret, refreshToken: a.refreshToken }
    };
  }
  var key = keyOf(conn && conn.key);
  return { personal: false, who: key.client_email, def: signIn.fromConnection({ auth: { type: 'serviceAccount', key: key, scope: SCOPE } }) };
}

/** An access token (kept by signIn until it runs out). A sign-in Google took back says so. */
async function tokenOf(login, opts) {
  try {
    return (await signIn.tokenFor(login.def, opts)).token;
  } catch (err) {
    if (login.personal && err.code === 'SIGN_IN_FAILED' && (err.status === 400 || err.status === 401)) {
      throw refuse('drive-upload: Google no longer accepts the sign-in of ' + login.who + ' (access was removed in their Google account, or it was unused for six months). Open the connection and sign in again.', 'SIGN_IN_EXPIRED', { status: err.status });
    }
    throw err;
  }
}

function folderNameOf(conn) {
  var n = String((conn && conn.folderName) || '').trim() || FOLDER_NAME;
  return n.replace(/[\\/]+/g, '_').slice(0, 255);
}

// Finding or making a person's folder, once at a time per account and name in
// this process — two uploads at once must not make two folders.
var making = new Map();

/** The app's folder in a person's My Drive: found (by name, of what the app made) or made. */
async function ownFolder(conn, login, token, signal) {
  if (conn.folder) return { id: folderIdOf(conn.folder), name: null };
  var name = folderNameOf(conn);
  var key = require('crypto').createHash('sha256').update(JSON.stringify([login.def.refreshToken, name, endpointOf(conn)])).digest('hex');
  if (making.has(key)) return making.get(key);
  var job = (async function() {
    var base = endpointOf(conn);
    var q = "name = '" + name.replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "' and mimeType = '" + FOLDER_MIME + "' and trashed = false";
    var res = await fetch(base + '/drive/v3/files?q=' + encodeURIComponent(q) + '&spaces=drive&pageSize=1&orderBy=createdTime&fields=files(id,name)',
      { headers: { authorization: 'Bearer ' + token }, signal: signal });
    if (!res.ok) throw await googleError(res, 'the folder', login);
    var found = ((await res.json()).files || [])[0];
    if (found) return { id: found.id, name: found.name, made: false };
    res = await fetch(base + '/drive/v3/files?fields=id,name', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json; charset=UTF-8' },
      body: JSON.stringify({ name: name, mimeType: FOLDER_MIME }),
      signal: signal
    });
    if (!res.ok) throw await googleError(res, 'making the folder', login);
    var made = await res.json();
    return { id: made.id, name: made.name || name, made: true };
  })();
  making.set(key, job);
  try { return await job; } finally { making.delete(key); }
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

async function googleError(res, what, login) {
  var body = await res.json().catch(function() { return {}; });
  var e = (body && body.error) || {};
  var reason = e.errors && e.errors[0] && e.errors[0].reason;
  if (login && login.personal) {
    if (reason === 'storageQuotaExceeded') return refuse('drive-upload: the Google Drive of ' + login.who + ' is full. Free some space there, or buy more storage.', 'DRIVE_FULL', { status: res.status });
    if (res.status === 404) return refuse('drive-upload: the folder is gone from the Google Drive of ' + login.who + ' (deleted, or not one this app made). Remove the folder from the connection, and the app makes a new one.', 'FOLDER_NOT_FOUND', { status: 404 });
    if (res.status === 401) return refuse('drive-upload: Google no longer accepts the sign-in of ' + login.who + '. Open the connection and sign in again.', 'SIGN_IN_EXPIRED', { status: 401 });
    if (res.status === 403) return refuse('drive-upload: Google refused (403' + (e.message ? ': ' + e.message : '') + '). Sign in again and allow access to Google Drive.', 'DRIVE_REFUSED', { status: 403 });
    return refuse('drive-upload: Google Drive refused ' + what + ' (' + res.status + (e.message ? ': ' + e.message : '') + ').', 'DRIVE_REFUSED', { status: res.status });
  }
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
async function probe(session, size, signal, login) {
  var res = await fetch(session, { method: 'PUT', headers: { 'content-range': 'bytes */' + size }, signal: signal });
  if (res.status === 200 || res.status === 201) return { done: await res.json() };
  if (res.status === 308) {
    var range = res.headers.get('range');
    return { next: range ? Number(range.split('-')[1]) + 1 : 0 };
  }
  throw await googleError(res, 'the upload', login);
}

/**
 * Check a connection without writing: signs in, opens the folder, says whether
 * files can go there. For a host's connection type `test`.
 * @returns {Promise<string>} what it found, in words
 */
async function checkFolder(conn, opts) {
  var o = opts || {};
  var login = loginOf(conn || {});
  if (login.personal) {
    // Made on first use: checking it is finding (or making) it — an empty folder, nothing else.
    var t = await tokenOf(login, o);
    var own = await ownFolder(conn, login, t, o.signal);
    if (own.name === null) {
      var r = await fetch(endpointOf(conn) + '/drive/v3/files/' + encodeURIComponent(own.id) + '?fields=id,name,mimeType,trashed',
        { headers: { authorization: 'Bearer ' + t }, signal: o.signal });
      if (!r.ok) throw await googleError(r, 'the folder', login);
      var got = await r.json();
      if (got.trashed) throw refuse('The folder "' + got.name + '" is in the bin of ' + login.who + '\'s Google Drive. Take it out of the bin.', 'FOLDER_NOT_FOUND');
      own.name = got.name;
    }
    return 'Signed in as ' + login.who + '. Files are saved in "' + own.name + '" in their My Drive' + (own.made ? ' (made just now).' : '.');
  }
  var key = keyOf(conn.key);
  var folder = folderIdOf(conn.folder);
  var token = await tokenOf(login, o);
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

module.exports = {
  name: 'drive-upload',
  // It writes, so it is never previewed.
  example: { id: '1AbCdEfGhIjKlMnOpQrStUvWxYz', name: 'shop-2026-11-13T02-00-05.dump', folder: '0AFolderIdInASharedDrive', bytes: 104857600, webViewLink: 'https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/view', deleted: false },
  description: 'Upload one file from this company\'s data folder to Google Drive: a shared-drive folder with a service account key, or the app\'s own folder in a person\'s Drive they signed in to; resumable, in pieces. Returns { id, name, folder, bytes, webViewLink, deleted }.',
  requires: [],

  inputSchema: [
    { name: 'connection', type: 'object', required: true, order: 1,
      description: '{ key, folder } (a service account key and a shared-drive folder) or { account, folderName? } (a person\'s Google sign-in and the app\'s folder in their Drive); a saved connection (connectionInfoId), resolved by the host.' },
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
    var login = loginOf(conn);
    var folder = login.personal ? null : folderIdOf(conn.folder);
    var file = dataDir.resolve(input.filePath, 'The file to upload');
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw refuse('drive-upload: "' + input.filePath + '" is not a file that exists.', 'FILE_NOT_FOUND');
    var size = fs.statSync(file).size;
    var name = nameFor(input, file);
    var base = endpointOf(conn);

    var token = await tokenOf(login, { signal: signal });
    if (login.personal) folder = (await ownFolder(conn, login, token, signal)).id;
    var start = await fetch(base + '/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true&fields=id,name,webViewLink', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json; charset=UTF-8',
        'x-upload-content-type': input.contentType || 'application/octet-stream',
        'x-upload-content-length': String(size)
      },
      body: JSON.stringify({ name: name, parents: [folder] }),
      signal: signal
    });
    if (!start.ok) throw await googleError(start, 'the upload', login);
    var session = start.headers.get('location');
    if (!session) throw refuse('drive-upload: Google Drive gave no upload address.', 'DRIVE_REFUSED');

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
        if (res && res.status < 500) throw await googleError(res, 'a piece of the file', login);
        // A dropped connection or a 5xx: wait, ask Google where it got to, go on from there.
        var resumed = false;
        for (var attempt = 0; attempt < RETRIES && !resumed; attempt++) {
          await sleep(Math.min(30000, 1000 * Math.pow(2, attempt)), signal);
          var at = await probe(session, size, signal, login).catch(function(e) { if (signal && signal.aborted) throw e; return e.status && e.status < 500 ? Promise.reject(e) : null; });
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
  folderIdOf: folderIdOf,
  SCOPE: SCOPE,
  // What a person's sign-in asks Google for: only the files the app makes.
  FILE_SCOPE: 'https://www.googleapis.com/auth/drive.file',
  FOLDER_NAME: FOLDER_NAME,
  PIECE: PIECE,
  // For tests.
  _keyOf: keyOf,
  _nameFor: nameFor
};
