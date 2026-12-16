// ONE S3 CLIENT FROM A SAVED CONNECTION — { bucket, region, accessKeyId,
// secretAccessKey, sessionToken?, prefix?, endpoint?, forcePathStyle? }, the
// shape @xeplr/connections' `s3` type saves. Used by s3-upload and by the
// signed links (lib/s3/presign.js), so both read a connection the same way.
//
// The AWS packages are peers, required here when first used, never at the top
// of a module (CLAUDE.md "Peer deps … are lazy").

function refuse(message, code) {
  var err = new Error(message);
  err.code = code;
  return err;
}

/** require() a peer, or refuse naming what to install. */
function peer(name, who) {
  try { return require(name); } catch (_) {
    throw refuse(who + ": '" + name + "' is not installed. Run: npm install " + name, 'MISSING_DEPENDENCY');
  }
}

/** The connection's bucket and region checked; `who` names the caller in the refusal. */
function checkConnection(conn, who) {
  if (!conn || !conn.bucket) throw refuse(who + ': the connection names no bucket.', 'NO_BUCKET');
  if (!conn.region && !conn.endpoint) throw refuse(who + ': the connection names no region.', 'NO_REGION');
  return conn;
}

/**
 * S3Client options for a connection. Checksums only when an operation needs
 * one: with the SDK's default ("when supported") a signed link carries a
 * checksum of an empty body, and the browser's real file is then refused.
 */
function clientConfig(conn) {
  var config = {
    region: conn.region || 'us-east-1',
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED'
  };
  if (conn.accessKeyId) {
    config.credentials = { accessKeyId: String(conn.accessKeyId), secretAccessKey: String(conn.secretAccessKey || '') };
    if (conn.sessionToken) config.credentials.sessionToken = String(conn.sessionToken);
  }
  if (conn.endpoint) config.endpoint = String(conn.endpoint);
  if (conn.forcePathStyle) config.forcePathStyle = true;
  return config;
}

/** <prefix> of the connection without slashes at either end ('' when none). */
function prefixOf(conn) {
  return String((conn && conn.prefix) || '').replace(/^\/+|\/+$/g, '');
}

module.exports = { refuse: refuse, peer: peer, checkConnection: checkConnection, clientConfig: clientConfig, prefixOf: prefixOf };
