// drive-personal-upload action — one file from this company's data folder to
// a folder in a PERSON'S own My Drive, signed in with Google.
//
// Sign-in: "Sign in with Google" once (OAuth, scope drive.file); the host
// keeps the refresh token, and every access token comes from it (signIn.js
// `oauth2-refresh`, tokens kept like every other). Unlike `drive-upload`
// (a service account, which has no storage of its own and needs a shared
// drive), this writes into the signed-in person's My Drive — a personal Gmail
// works, and no key file is needed. With drive.file the app sees ONLY the
// files and folders it made itself, nothing else in the Drive.
//
// The file stays PRIVATE: no permission is ever added ("anyone with the link"
// is never set). Only the Drive's owner — and the app, through its token —
// can open it.
//
// The folder: `folder` (an id or link) when given, else one named
// `folderName` (default "Uploads") at the top of My Drive, found or
// made on the first upload. drive.file finds only a folder the app made.
//
// Google's RESUMABLE upload, in 8 MB pieces (a multiple of 256 KiB, as Google
// requires), so a file of any size needs one piece of memory. A piece that
// fails on a dropped connection or a 5xx is tried again from where Google
// says it got to (a `bytes */<size>` probe), never from the start.
//
// The connection: { clientId, clientSecret, refreshToken, folder?,
// folderName?, endpoint?, tokenUrl? } — an OAuth client's ID and secret
// (Google Cloud → Credentials → OAuth client ID → Web application) and the
// refresh token the sign-in gave. `endpoint` (default
// https://www.googleapis.com) and `tokenUrl` only for a stand-in in tests.
// A saved connection (connectionInfoId) the host resolves; never typed into
// a step.
//
// No peer deps: Node's fetch.

var fs = require('fs');
var path = require('path');
var dataDir = require('../../dataDir');
var signIn = require('../../signIn');

var SCOPE = 'https://www.googleapis.com/auth/drive.file';
var ENDPOINT = 'https://www.googleapis.com';
var TOKEN_URL = 'https://oauth2.googleapis.com/token';
var PIECE = 8 * 1024 * 1024;
var RETRIES = 5;
var FOLDER_MIME = 'application/vnd.google-apps.folder';
var DEFAULT_FOLDER = 'Uploads';
var AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
// What Sign in with Google asks for: openid + email (to show who signed in) and drive.file.
var SCOPES = ['openid', 'email', SCOPE];

function refuse(message, code, extra) {
  var err = new Error(message);
  err.code = code;
  if (extra) Object.assign(err, extra);
  return err;
}

/** The sign-in parts of the connection; refused when it was never signed in. */
function loginOf(conn) {
  var c = conn || {};
  if (!c.clientId || !c.clientSecret) {
    throw refuse('drive-personal-upload: the connection has no OAuth client ID and secret (Google Cloud → Credentials → OAuth client ID → Web application).', 'CLIENT_MISSING');
  }
  if (!c.refreshToken) {
    throw refuse('drive-personal-upload: this connection has not been signed in yet. Open it and press "Sign in with Google".', 'NOT_SIGNED_IN');
  }
  return c;
}

/** A folder's id from its link (…/folders/<id>, ?id=<id>) or the id itself; null when none is given. */
function folderIdOf(value) {
  var s = String(value || '').trim();
  if (!s) return null;
  var m = /\/folders\/([A-Za-z0-9_-]+)/.exec(s) || /[?&]id=([A-Za-z0-9_-]+)/.exec(s);
  if (m) return m[1];
  if (/^[A-Za-z0-9_-]{10,}$/.test(s)) return s;
  throw refuse('drive-personal-upload: the connection\'s folder is not a folder link (https://drive.google.com/drive/folders/…) or id.', 'FOLDER_INVALID');
}

/** A name for the file in Drive: `name` as given, else the file's own; no folders in it. */
function nameFor(input, file) {
  var n = String(input.name || '').trim() || path.basename(file);
  return n.replace(/[\\/]+/g, '_').slice(0, 255);
}

function endpointOf(conn) {
  return String(conn.endpoint || ENDPOINT).replace(/\/+$/, '');
}

/** An access token from the kept refresh token (kept by signIn until it runs out). */
async function tokenOf(conn, opts) {
  var def = signIn.fromConnection({ auth: { type: 'oauth2', grant: 'authorization_code', tokenUrl: conn.tokenUrl || TOKEN_URL,
    clientId: conn.clientId, clientSecret: conn.clientSecret, refreshToken: conn.refreshToken } });
  var got = await signIn.tokenFor(def, opts);
  return got.token;
}

function sleep(ms, signal) {
  return new Promise(function(resolve, reject) {
    var t = setTimeout(done, ms);
    if (t.unref) t.unref();
    function done() { if (signal) signal.removeEventListener('abort', stop); resolve(); }
    function stop() { clearTimeout(t); reject(refuse('drive-personal-upload: stopped.', 'STOPPED')); }
    if (signal) {
      if (signal.aborted) return stop();
      signal.addEventListener('abort', stop, { once: true });
    }
  });
}

async function googleError(res, what) {
  var body = await res.json().catch(function() { return {}; });
  var e = (body && body.error) || {};
  if (res.status === 401) {
    return refuse('drive-personal-upload: Google no longer accepts this sign-in. Open the connection and press "Sign in with Google" again.', 'NOT_SIGNED_IN', { status: 401 });
  }
  if (res.status === 404) {
    return refuse('drive-personal-upload: the folder was not found. With drive.file the app sees only a folder it made itself — leave the folder empty to let it make one.', 'FOLDER_NOT_FOUND', { status: 404 });
  }
  if (res.status === 403) {
    return refuse('drive-personal-upload: Google refused (403' + (e.message ? ': ' + e.message : '') + '). Turn on the Google Drive API for the OAuth client\'s project.', 'DRIVE_REFUSED', { status: 403 });
  }
  return refuse('drive-personal-upload: Google Drive refused ' + what + ' (' + res.status + (e.message ? ': ' + e.message : '') + ').', 'DRIVE_REFUSED', { status: res.status });
}

/** The folder to write into: the given one, else the app's own (found or made) at the top of My Drive. */
async function folderFor(conn, token, signal) {
  var given = folderIdOf(conn.folder);
  if (given) return given;
  var base = endpointOf(conn);
  var name = String(conn.folderName || '').trim() || DEFAULT_FOLDER;
  var q = "mimeType='" + FOLDER_MIME + "' and name='" + name.replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "' and 'root' in parents and trashed=false";
  var found = await fetch(base + '/drive/v3/files?q=' + encodeURIComponent(q) + '&fields=files(id,name)&pageSize=1',
    { headers: { authorization: 'Bearer ' + token }, signal: signal });
  if (!found.ok) throw await googleError(found, 'the folder');
  var list = await found.json();
  if (list.files && list.files[0]) return list.files[0].id;
  var made = await fetch(base + '/drive/v3/files?fields=id', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json; charset=UTF-8' },
    body: JSON.stringify({ name: name, mimeType: FOLDER_MIME, parents: ['root'] }),
    signal: signal
  });
  if (!made.ok) throw await googleError(made, 'making the folder');
  return (await made.json()).id;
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
  var c = loginOf(conn);
  var token = await tokenOf(c, o);
  var folder = await folderFor(c, token, o.signal);
  var headers = {
    authorization: 'Bearer ' + token,
    'content-type': 'application/json; charset=UTF-8',
    'x-upload-content-type': s.contentType || 'application/octet-stream'
  };
  if (s.bytes != null) headers['x-upload-content-length'] = String(s.bytes);
  if (s.origin) headers.origin = s.origin;
  var start = await fetch(endpointOf(c) + '/upload/drive/v3/files?uploadType=resumable&fields=id,name,webViewLink', {
    method: 'POST',
    headers: headers,
    body: JSON.stringify({ name: s.name, parents: [folder] }),
    signal: o.signal
  });
  if (!start.ok) throw await googleError(start, 'the upload');
  var url = start.headers.get('location');
  if (!url) throw refuse('drive-personal-upload: Google Drive gave no upload address.', 'DRIVE_REFUSED');
  return { url: url, folder: folder, name: s.name };
}

/**
 * The newest file of this name in the connection's folder, or null: how the
 * server learns that a file sent with a link arrived, and its id. With
 * drive.file it sees only files the app made — a linked upload is one.
 * → { id, name, bytes, webViewLink } | null
 */
async function findFile(conn, name, opts) {
  var o = opts || {};
  var c = loginOf(conn);
  var token = await tokenOf(c, o);
  var folder = await folderFor(c, token, o.signal);
  var q = "name='" + String(name || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "' and '" + folder + "' in parents and trashed=false";
  var res = await fetch(endpointOf(c) + '/drive/v3/files?q=' + encodeURIComponent(q) +
    '&orderBy=createdTime%20desc&pageSize=1&fields=files(id,name,size,webViewLink)',
    { headers: { authorization: 'Bearer ' + token }, signal: o.signal });
  if (!res.ok) throw await googleError(res, 'the file');
  var f = ((await res.json()).files || [])[0];
  return f ? { id: f.id, name: f.name, bytes: f.size == null ? null : Number(f.size), webViewLink: f.webViewLink || null } : null;
}

module.exports = {
  name: 'drive-personal-upload',
  // It writes, so it is never previewed.
  example: { id: '1AbCdEfGhIjKlMnOpQrStUvWxYz', name: 'interview-2026-12-14.webm', folder: '1FolderIdInMyDrive', bytes: 7116119, webViewLink: 'https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/view', deleted: false },
  description: 'Upload one file from this company\'s data folder to a folder in a person\'s own My Drive, signed in with Google (drive.file — the app sees only its own files; the file stays private); resumable, in pieces. Returns { id, name, folder, bytes, webViewLink, deleted }.',
  requires: [],

  inputSchema: [
    { name: 'connection', type: 'object', required: true, order: 1,
      description: '{ clientId, clientSecret, refreshToken, folder?, folderName? } — an OAuth client and the refresh token "Sign in with Google" gave; a saved connection (connectionInfoId), resolved by the host.' },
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
    var conn = loginOf(input.connection);
    var file = dataDir.resolve(input.filePath, 'The file to upload');
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw refuse('drive-personal-upload: "' + input.filePath + '" is not a file that exists.', 'FILE_NOT_FOUND');
    var size = fs.statSync(file).size;
    var name = nameFor(input, file);

    // The session is opened by openSession (also drive-upload-link's), then the pieces go from here.
    var opened = await openSession(conn, { name: name, contentType: input.contentType, bytes: size }, { signal: signal });
    var session = opened.url;
    var folder = opened.folder;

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
        if (!resumed) throw refuse('drive-personal-upload: Google Drive stopped answering while the file was being sent.', 'DRIVE_UNREACHABLE', { transient: true });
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

  // For a host's connection type: check a connection without writing — signs
  // in and finds (or makes) the folder.
  checkFolder: checkFolder,
  // For drive-upload-link (and a host): open a session, find a sent file.
  openSession: openSession,
  findFile: findFile,
  // For a host's "Sign in with Google": the Google page to send the person
  // to, and the code Google sends back → the refresh token to keep.
  authUrl: authUrl,
  exchangeCode: exchangeCode,
  // For a host that plays or serves a stored file: its bytes (Range passed on).
  download: download,
  SCOPES: SCOPES,
  folderIdOf: folderIdOf,
  SCOPE: SCOPE,
  PIECE: PIECE,
  // For tests.
  _nameFor: nameFor
};

async function probe(session, size, signal) {
  var res = await fetch(session, { method: 'PUT', headers: { 'content-range': 'bytes */' + size }, signal: signal });
  if (res.status === 200 || res.status === 201) return { done: await res.json() };
  if (res.status === 308) {
    var range = res.headers.get('range');
    return { next: range ? Number(range.split('-')[1]) + 1 : 0 };
  }
  throw await googleError(res, 'the upload');
}

async function checkFolder(conn, opts) {
  var o = opts || {};
  var c = loginOf(conn);
  var token = await tokenOf(c, o);
  var folder = await folderFor(c, token, o.signal);
  var res = await fetch(endpointOf(c) + '/drive/v3/files/' + encodeURIComponent(folder) + '?fields=id,name,mimeType',
    { headers: { authorization: 'Bearer ' + token }, signal: o.signal });
  if (!res.ok) throw await googleError(res, 'the folder');
  var f = await res.json();
  if (f.mimeType && f.mimeType !== FOLDER_MIME) throw refuse('"' + (f.name || folder) + '" is a file, not a folder.', 'NOT_A_FOLDER');
  return 'Signed in, and can save files in "' + f.name + '".';
}

// ── Sign in with Google (for the host's connection type) ──────────────────
//
// The host owns the address Google sends the person back to (its own route)
// and the `state` it signs; this only builds Google's page and turns the code
// into the refresh token the connection keeps. openid + email, so the host
// can show which account signed in.


/** The Google page that asks the person to allow the app. opts: { redirectUri, state }. */
function authUrl(conn, opts) {
  var o = opts || {};
  if (!conn || !conn.clientId) throw refuse('drive-personal-upload: the connection has no OAuth client ID.', 'CLIENT_MISSING');
  var q = new URLSearchParams({
    client_id: conn.clientId,
    redirect_uri: o.redirectUri || '',
    response_type: 'code',
    scope: SCOPES.join(' '),
    access_type: 'offline',     // a refresh token, so uploads work later with nobody there
    prompt: 'consent',          // always give one, even on a second sign-in
    include_granted_scopes: 'true',
    state: o.state || ''
  });
  return AUTH_URL + '?' + q.toString();
}

async function tokenCall(conn, params) {
  var res = await fetch(conn.tokenUrl || TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString()
  });
  var body = {};
  try { body = await res.json(); } catch (_) { /* not JSON */ }
  if (!res.ok) {
    var why = body.error_description || body.error || ('status ' + res.status);
    if (body.error === 'invalid_grant') throw refuse('Google no longer accepts this sign-in (' + why + '). Press "Sign in with Google" again.', 'SIGN_IN_EXPIRED', { status: 401 });
    if (body.error === 'invalid_client') throw refuse('Google does not know this client ID and secret. Check them in Google Cloud → Credentials.', 'CLIENT_INVALID', { status: 400 });
    throw refuse('Google refused the sign-in: ' + why, 'GOOGLE_REFUSED', { status: 502 });
  }
  return body;
}

/** "Allow" → the code Google sent back → { refreshToken, account }. opts: { code, redirectUri }. */
async function exchangeCode(conn, opts) {
  var o = opts || {};
  var t = await tokenCall(conn, {
    code: o.code, client_id: conn.clientId, client_secret: conn.clientSecret,
    redirect_uri: o.redirectUri || '', grant_type: 'authorization_code'
  });
  if (!t.refresh_token) throw refuse('Google gave no lasting sign-in. Remove the app from your Google account\'s third-party access, then sign in again.', 'NO_REFRESH_TOKEN', { status: 502 });
  var account = '';
  try { account = JSON.parse(Buffer.from(String(t.id_token).split('.')[1], 'base64url').toString('utf8')).email || ''; } catch (_) { /* no email */ }
  return { refreshToken: t.refresh_token, account: account };
}

/** A stored file's bytes, as Google answers them (a fetch Response). opts: { range, signal }. */
async function download(conn, fileId, opts) {
  var o = opts || {};
  var c = loginOf(conn);
  var token = await tokenOf(c, o);
  var headers = { authorization: 'Bearer ' + token };
  if (o.range && /^bytes=\d*-\d*$/.test(o.range)) headers.range = o.range;
  var res = await fetch(endpointOf(c) + '/drive/v3/files/' + encodeURIComponent(fileId) + '?alt=media', { headers: headers, signal: o.signal });
  if (!res.ok && res.status !== 206) throw await googleError(res, 'the file');
  return res;
}
