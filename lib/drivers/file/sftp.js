// SFTP source — files on another server, over SSH. Peer: ssh2-sftp-client.
//
// The same interface as local.js. `config` is the saved connection merged with
// the call's own settings:
//
//   host, port (22), username, and password or privateKey (+ passphrase)
//   hostKey     the server's key fingerprint, as `ssh-keygen -lf` shows it
//               (SHA256:…). Several may be given, separated by spaces or commas.
//   timeoutMs   how long to wait to connect (default 20 s)
//   path        the remote file or folder
//
// THE SERVER'S KEY IS CHECKED, ALWAYS. Without it anybody between here and the
// server could answer in its place and be handed the password and the files.
// A connection with no hostKey is refused, and the refusal names the key the
// server showed (err.hostKey), so a person can confirm it with the server's
// owner and paste it into the connection — never trusted on its own.
//
// Each call opens its own session and closes it: a stream closes the session
// when it ends, is destroyed, or fails. openPath downloads into the tenant's
// scratch folder (formats that seek: Excel, Parquet); release() deletes it.

var crypto = require('crypto');
var path = require('path');
var fsp = require('fs/promises');
var dataDir = require('../../dataDir');

function refusal(message, code, extra) {
  var err = new Error(message);
  err.code = code;
  if (extra) Object.assign(err, extra);
  return err;
}

/** A host key as ssh-keygen prints it: SHA256:<base64, no padding>. */
function fingerprint(key) {
  return 'SHA256:' + crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
}

function trustedKeys(config) {
  return String((config && config.hostKey) || '').split(/[\s,]+/).filter(Boolean).map(function(k) {
    return /^SHA256:/i.test(k) ? 'SHA256:' + k.slice(7) : 'SHA256:' + k;
  });
}

function remote(p) { return String(p || '').replace(/\\/g, '/'); }

async function open(config) {
  var c = config || {};
  if (!c.host) throw refusal('SFTP: the connection needs the server\'s address (host).', 'SFTP_HOST_REQUIRED');
  if (!c.username) throw refusal('SFTP: the connection needs a user name.', 'SFTP_USER_REQUIRED');
  var allowed = trustedKeys(c);
  var Client = require('ssh2-sftp-client');
  var sftp = new Client('xeplr-actions');
  var seen = null;
  try {
    await sftp.connect({
      host: c.host,
      port: Number(c.port) || 22,
      username: c.username,
      password: c.password || undefined,
      privateKey: c.privateKey || undefined,
      passphrase: c.passphrase || undefined,
      readyTimeout: Number(c.timeoutMs) || 20000,
      hostVerifier: function(key) {
        seen = fingerprint(key);
        return allowed.indexOf(seen) !== -1;
      }
    });
  } catch (err) {
    await sftp.end().catch(function() {});
    if (seen && allowed.indexOf(seen) === -1) {
      throw refusal(allowed.length
        ? 'SFTP: ' + c.host + ' answered with the key ' + seen + ', not the one this connection trusts. Someone may be between here and the server — check with its owner before changing the connection.'
        : 'SFTP: confirm ' + c.host + '\'s key with the server\'s owner, then put it in the connection\'s host key. The server showed ' + seen + '.',
        'SFTP_HOST_KEY', { hostKey: seen });
    }
    throw refusal('SFTP: could not connect to ' + c.host + ' — ' + err.message, 'SFTP_CONNECT_FAILED');
  }
  return sftp;
}

/** Run fn with a session, closed after it whatever happens. */
async function withSession(config, fn) {
  var sftp = await open(config);
  try { return await fn(sftp); } finally { await sftp.end().catch(function() {}); }
}

module.exports = {
  requires: ['ssh2-sftp-client'],

  async openStream(config) {
    if (!config || !config.path) throw new Error('sftp source: config.path is required');
    var sftp = await open(config);
    var stream;
    try {
      stream = sftp.createReadStream(remote(config.path), config.encoding ? { encoding: config.encoding } : {});
    } catch (err) {
      await sftp.end().catch(function() {});
      throw err;
    }
    var ended = false;
    function done() { if (!ended) { ended = true; sftp.end().catch(function() {}); } }
    stream.once('close', done);
    stream.once('end', done);
    stream.once('error', done);
    return stream;
  },

  // Formats that seek (Excel, Parquet) read a local copy, made in the
  // tenant's scratch folder; release() deletes it once the rows are read.
  async openPath(config) {
    if (!config || !config.path) throw new Error('sftp source: config.path is required');
    var local = path.join(dataDir.scratch(), 'sftp-' + crypto.randomBytes(6).toString('hex') + path.posix.extname(remote(config.path)));
    await withSession(config, function(sftp) { return sftp.fastGet(remote(config.path), local); });
    return local;
  },

  async release(localPath) {
    if (localPath) await fsp.unlink(localPath).catch(function() {});
  },

  async listFiles(config) {
    var dir = remote(config && config.path).replace(/\/+$/, '') || '.';
    return withSession(config, async function(sftp) {
      var entries = await sftp.list(dir);
      return entries.filter(function(e) { return e.type === '-'; }).map(function(e) {
        return { name: e.name, path: path.posix.join(dir, e.name), size: e.size, mtime: new Date(e.modifyTime).toISOString() };
      });
    });
  },

  async writeFile(config, opts) {
    if (!config || !config.path) throw new Error('sftp source: config.path is required for writeFile');
    var body;
    if (opts.filePath) body = dataDir.resolve(opts.filePath, 'The file to copy');
    else if (opts.content != null) body = Buffer.from(opts.content);
    else throw new Error('sftp source: writeFile requires opts.content or opts.filePath');
    await withSession(config, function(sftp) { return sftp.put(body, remote(config.path)); });
    var bytes = opts.filePath ? (await fsp.stat(body)).size : body.length;
    return { bytes: bytes };
  },

  async moveFile(config, opts) {
    if (!opts || !opts.from || !opts.to) throw new Error('sftp source: moveFile requires from + to');
    await withSession(config, function(sftp) { return sftp.rename(remote(opts.from), remote(opts.to)); });
  },

  async deleteFile(config) {
    if (!config || !config.path) throw new Error('sftp source: config.path is required for deleteFile');
    await withSession(config, function(sftp) { return sftp.delete(remote(config.path)); });
  },

  // For tests.
  _fingerprint: fingerprint
};
