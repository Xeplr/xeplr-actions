// ONE CALL TO ANOTHER SYSTEM'S API — the part every API-reading step shares.
//
// http-request is this plus its inputs and output; the service readers
// (builtins/connectors/: Shopify, Google Sheets, Meta Ads) call it page after
// page. One copy of: where the call goes (a saved connection's address), how
// it signs in (lib/signIn.js), retries, a 401 renewing the token once, and the
// run's stop switch.
//
//   send(conn, call, opts) → { res, url }
//     conn   a saved API connection: { baseUrl, headers?, auth }   (see http-request.js)
//     call   { method, path, query, body, bodyType, headers, signInWith }
//     opts   { timeoutMs = 30000, retries = 2, retryAfterMs = 1000, signal }
//
//   json(conn, call, opts) → the parsed answer, refusing a status that is not 2xx.

var signIn = require('./signIn');

var readBody = signIn.readBody;

function apiError(message, code, extra) {
  var err = new Error(message);
  err.code = code;
  Object.assign(err, extra || {});
  return err;
}

function sleep(ms, signal) {
  return new Promise(function(resolve) {
    var t = setTimeout(resolve, ms);
    if (t.unref) t.unref();
    if (signal) signal.addEventListener('abort', function() { clearTimeout(t); resolve(); }, { once: true });
  });
}

/** The full address: a path is joined to the connection's base; a whole URL must stay on it. */
function addressOf(conn, call) {
  var raw = String(call.path || '').trim();
  var base = conn && conn.baseUrl ? String(conn.baseUrl).replace(/\/+$/, '') : '';
  var url;
  if (/^https?:\/\//i.test(raw)) {
    url = new URL(raw);
    // A saved connection signs in to ITS address only: a whole URL elsewhere
    // would send the key to whoever is there.
    if (base && url.origin !== new URL(base).origin) {
      throw apiError('"' + raw + '" is not on this connection\'s address (' + base + '). Give a path, e.g. /statements.', 'URL_NOT_ON_CONNECTION');
    }
  } else {
    if (!base) throw apiError('Give a whole address (https://…), or pick a saved connection and give a path.', 'URL_REQUIRED');
    url = new URL(base + (raw ? '/' + raw.replace(/^\/+/, '') : ''));
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw apiError('Only http and https addresses.', 'URL_REQUIRED');
  Object.keys(call.query || {}).forEach(function(k) {
    var v = call.query[k];
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
  });
  return url;
}

/** A body as fetch sends it, and its content type. */
function bodyOf(call) {
  if (call.body === undefined || call.body === null || call.body === '') return { body: undefined };
  var kind = call.bodyType || (typeof call.body === 'string' ? 'text' : 'json');
  if (kind === 'json') return { body: typeof call.body === 'string' ? call.body : JSON.stringify(call.body), type: 'application/json' };
  if (kind === 'form') {
    var form = new URLSearchParams();
    Object.keys(call.body || {}).forEach(function(k) { form.set(k, String(call.body[k])); });
    return { body: form.toString(), type: 'application/x-www-form-urlencoded' };
  }
  return { body: String(call.body), type: 'text/plain' };
}

/** The connection's sign-in kinds that fetch a token (and so can be renewed after a 401). */
function signsIn(auth) {
  return Boolean(auth) && signIn.TOKEN_KINDS.indexOf(auth.type) !== -1;
}

/** Headers for one call: the connection's, the sign-in's, then the call's own. */
async function headersFor(conn, call, url, opts) {
  var h = { accept: 'application/json, text/plain;q=0.9, */*;q=0.8' };
  Object.assign(h, (conn && conn.headers) || {});
  var auth = (conn && conn.auth) || { type: 'none' };
  if (auth.type === 'apiKey') {
    if (auth.in === 'query') url.searchParams.set(auth.name || 'api_key', auth.value || '');
    else h[auth.name || 'X-API-Key'] = auth.value || '';
  } else if (auth.type === 'bearer') {
    h.authorization = 'Bearer ' + (auth.token || '');
  } else if (auth.type === 'basic') {
    h.authorization = 'Basic ' + Buffer.from((auth.username || '') + ':' + (auth.password || '')).toString('base64');
  } else if (signsIn(auth)) {
    var got = await signIn.tokenFor(signIn.fromConnection(conn), opts);
    // The prefix as words ("Bearer", "Token", or none): the space is ours, so a
    // form that trims what was typed still sends "Token abc", not "Tokenabc".
    var p = auth.prefix === undefined || auth.prefix === null ? 'Bearer' : String(auth.prefix).trim();
    h[auth.header || 'authorization'] = p ? p + ' ' + got.token : got.token;
  } else if (auth.type && auth.type !== 'none') {
    throw apiError('"' + auth.type + '" is not a way of signing in. Kinds: none, apiKey, bearer, basic, ' + signIn.TOKEN_KINDS.join(', ') + '.', 'AUTH_UNKNOWN');
  }
  // A token from an earlier get-access-token step. Renewed from its kept
  // definition when it ran out, so a long run keeps working.
  var w = call.signInWith;
  if (w && w.ref) {
    var def = await signIn.definitionOf(w.ref);
    var token = w.token;
    if (def) token = (await signIn.tokenFor(def, opts)).token;
    else if (w.expiresAt && Date.parse(w.expiresAt) <= Date.now()) {
      throw apiError('The token from "Get access token" ran out and its sign-in is no longer kept here. Run that step again.', 'TOKEN_EXPIRED');
    }
    var prefix = w.prefix === undefined || w.prefix === null ? 'Bearer' : String(w.prefix);
    h[(w.header || 'Authorization').toLowerCase()] = prefix ? prefix + ' ' + token : token;
  }
  Object.assign(h, call.headers || {});
  return h;
}

/** A token from a get-access-token step goes only to the address it was got for. */
function checkTokenAddress(call, url) {
  var w = call.signInWith;
  if (!w || !w.ref) return;
  var allowed = w.origin ? String(w.origin) : null;
  if (!allowed || url.origin !== new URL(allowed).origin) {
    throw apiError('The token from "Get access token" is for ' + (allowed || 'its sign-in address') + ', not ' + url.origin +
      '. Give the API\'s address on that step ("For the API at").', 'TOKEN_NOT_FOR_URL');
  }
}

/** How long to wait before try `n`: Retry-After when the API says, else 1s, 2s, 4s… */
function waitFor(res, n, baseMs) {
  var after = res && res.headers && res.headers.get('retry-after');
  if (after && !isNaN(Number(after))) return Math.min(60000, Number(after) * 1000);
  return baseMs * Math.pow(2, n - 1);
}

/**
 * One call, with retries (network failure, 429, 5xx), one sign-in renewal on
 * a 401, and the stop switch. The answer is NOT read: the caller reads it.
 */
async function send(conn, call, opts) {
  var o = opts || {};
  var method = String(call.method || 'GET').toUpperCase();
  var timeoutMs = Math.max(1000, Number(o.timeoutMs) || 30000);
  var retries = Math.max(0, Math.min(10, o.retries == null ? 2 : Number(o.retries)));
  var baseWait = Math.max(0, o.retryAfterMs == null ? 1000 : Number(o.retryAfterMs));
  var sent = method === 'GET' || method === 'DELETE' ? { body: undefined } : bodyOf(call);
  var signOpts = { timeoutMs: timeoutMs, signal: o.signal };
  var refreshed = false;
  var res, url;
  for (var attempt = 0; ; attempt++) {
    url = addressOf(conn, call);
    checkTokenAddress(call, url);
    var headers = await headersFor(conn, call, url, signOpts);
    if (sent.type && !Object.keys(headers).some(function(k) { return k.toLowerCase() === 'content-type'; })) headers['content-type'] = sent.type;
    try {
      res = await signIn.timed(url.toString(), { method: method, headers: headers, body: sent.body }, timeoutMs, o.signal);
    } catch (err) {
      if (err.transient && attempt < retries) { await sleep(baseWait * Math.pow(2, attempt), o.signal); continue; }
      throw err;
    }
    // A kept token the API no longer takes: throw it away and sign in again, once.
    if (res.status === 401 && !refreshed) {
      var renew = null;
      if (conn && signsIn(conn.auth)) renew = signIn.fromConnection(conn);
      else if (call.signInWith && call.signInWith.ref) renew = await signIn.definitionOf(call.signInWith.ref);
      if (renew) {
        await res.text().catch(function() {});
        await signIn.forget(renew);
        refreshed = true;
        attempt--;
        continue;
      }
    }
    if ((res.status === 429 || res.status >= 500) && attempt < retries) {
      await res.text().catch(function() {});
      await sleep(waitFor(res, attempt + 1, baseWait), o.signal);
      continue;
    }
    return { res: res, url: url };
  }
}

/** The answer of a call that must succeed: parsed, or a refusal naming the status and the start of the answer. */
async function json(conn, call, opts) {
  var r = await send(conn, call, opts);
  var body = await readBody(r.res);
  if (!r.res.ok) {
    var said = typeof body === 'string' ? body : JSON.stringify(body);
    throw apiError(String(call.method || 'GET').toUpperCase() + ' ' + r.url.pathname + ' answered ' + r.res.status +
      (said ? ': ' + said.slice(0, 300) : '') + '.', 'HTTP_' + r.res.status, { status: r.res.status, body: body });
  }
  return body;
}

module.exports = {
  send: send,
  json: json,
  readBody: readBody,
  sleep: sleep,
  apiError: apiError,
  addressOf: addressOf
};
