// http-request action — call another system's API.
//
// One call: a method, a path on the API, query values, headers and a body,
// and the answer back as { status, ok, body, headers }. The body is parsed
// JSON when the answer says it is JSON, else text.
//
// WHERE AND AS WHOM come from a saved connection (`connectionInfoId`), which
// the host turns into `connection` just before the call (resolveConnections):
//
//   { baseUrl: 'https://api.bank.example/v2',
//     headers?: { 'X-Tenant': 'acme' },
//     auth: { type: 'none' }
//         | { type: 'apiKey', in: 'header' | 'query', name: 'X-API-Key', value }
//         | { type: 'bearer', token }
//         | { type: 'basic', username, password }
//         | { type: 'login', url, method?, body?, tokenPath, header?, prefix?, expiresInPath? }
//         | { type: 'oauth2', tokenUrl, clientId, clientSecret, scope?, audience? } }
//
// so a workflow never holds a key or a password, and a step's recorded input
// holds only the id. Without a saved connection, `path` may be a whole
// address (a public API that needs no sign-in).
//
// A TOKEN FROM A LOGIN CALL OR OAUTH is fetched once and kept in this process
// until it runs out (or, with no expiry given, for 10 minutes). A 401 throws
// it away and the call is tried once more with a fresh one.
//
// RETRIES: a network failure, 429 or 5xx is tried again (`retries`, default
// 2), waiting longer each time, or as long as Retry-After asks. A 4xx other
// than 401/429 is the API refusing the request and is not retried.
//
// A STATUS THAT IS NOT 2xx fails the step (`failOnError`, default true),
// saying the status and the start of the answer. Off: the step succeeds and
// the arrows can branch on output.status.

var signIn = require('../signIn');
var apiCall = require('../apiCall');

var readBody = apiCall.readBody;

module.exports = {
  name: 'http-request',
  description: 'Call another system\'s API: a method, a path, query values, headers and a body. ' +
               'Signs in with a saved connection. Returns { status, ok, body, headers }.',
  requires: [],
  inputSchema: [
    { name: 'connectionInfoId', type: 'string', order: 1, optionsFrom: 'apis',
      description: 'A saved API connection: its address and how to sign in. Resolved on the server.' },
    { name: 'connection', type: 'object', order: 2, system: true,
      description: 'Filled from the saved connection: { baseUrl, headers?, auth }.' },
    { name: 'signInWith', type: 'object', order: 2.5, stepsOf: 'get-access-token', label: 'Sign in with a token from',
      description: 'A token from an earlier "Get access token" step, e.g. "{steps.token.output}". Sent as its header (Authorization: Bearer …) to the API it was got for.' },
    { name: 'method', type: 'string', default: 'GET', order: 3, options: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
      description: 'GET reads; POST sends something new; PUT / PATCH change; DELETE removes.' },
    { name: 'path', type: 'string', order: 4,
      description: 'Where on the API, e.g. /statements. Or a whole address (https://…) with no saved connection.' },
    { name: 'query', type: 'object', order: 5,
      description: 'Values for the address, e.g. { "from": "{trigger.window.from|date:YYYY-MM-DD}" }.' },
    { name: 'body', type: 'object', order: 6,
      description: 'What to send with POST / PUT / PATCH, e.g. { "rows": "{steps.match.output.rows}" }.' },
    { name: 'bodyType', type: 'string', default: 'json', order: 7, group: 'Advanced', options: ['json', 'form', 'text'],
      description: 'How the body is sent: json, a form, or plain text.' },
    { name: 'headers', type: 'object', order: 8, group: 'Advanced',
      description: 'Extra headers for this call. The sign-in is added from the connection.' },
    { name: 'failOnError', type: 'boolean', default: true, order: 9, group: 'Advanced',
      description: 'On: a status that is not 2xx fails the step. Off: the step succeeds and the arrows branch on output.status.' },
    { name: 'retries', type: 'number', default: 2, order: 10, group: 'Advanced',
      description: 'Tries again on a network failure, 429 or 5xx, waiting longer each time.' },
    { name: 'retryAfterMs', type: 'number', default: 1000, order: 11, group: 'Advanced',
      description: 'The first wait between tries; it doubles each time, unless the API says Retry-After.' },
    { name: 'timeoutMs', type: 'number', default: 30000, order: 12, group: 'Advanced',
      description: 'How long to wait for an answer.' }
  ],
  outputSchema: [
    { name: 'status', type: 'number', description: 'The HTTP status, e.g. 200.' },
    { name: 'ok', type: 'boolean', description: 'Whether it was 2xx.' },
    { name: 'body', type: 'object', description: 'The answer: parsed JSON, or text.' },
    { name: 'headers', type: 'object', description: 'The answer\'s content-type, and any rate-limit or paging headers.' }
  ],

  execute: async function(ctx) {
    var input = ctx.input || {};
    var conn = input.connection || null;
    if (input.connectionInfoId && !conn) throw apiCall.apiError('The saved connection was not resolved.', 'CONNECTION_NOT_FOUND');
    var method = String(input.method || 'GET').toUpperCase();
    var system = ctx.system || {};
    // One copy of the call itself, shared with the service readers (lib/apiCall.js).
    var r = await apiCall.send(conn, input, {
      timeoutMs: input.timeoutMs, retries: input.retries, retryAfterMs: input.retryAfterMs, signal: system.signal
    });
    var res = r.res;
    var url = r.url;

    var body = await readBody(res);
    var kept = {};
    res.headers.forEach(function(v, k) {
      if (k === 'content-type' || k === 'link' || /^x-(rate|ratelimit|total|page|next)/i.test(k) || /^ratelimit/i.test(k)) kept[k] = v;
    });
    if (!res.ok && input.failOnError !== false) {
      var said = typeof body === 'string' ? body : JSON.stringify(body);
      throw apiCall.apiError(method + ' ' + url.pathname + ' answered ' + res.status + (said ? ': ' + said.slice(0, 300) : '') + '.', 'HTTP_' + res.status, { status: res.status });
    }
    return { status: res.status, ok: res.ok, body: body, headers: kept };
  },

  // For tests: forget every kept token.
  _forgetTokens: function() { signIn._forgetAll(); }
};
