// The `api` sender of the notify step: hands the call on to another system's
// API, through a saved API connection (its address and sign-in kept once,
// sealed — Settings → Connections), by the one API-call code every step uses
// (lib/apiCall.js: sign-in, a 401 renewing the token once, retries on 429 and
// 5xx, the run's stop switch).
//
//   connectionInfoId  the saved API connection (resolved by the host into
//                     `connection`, never stored)
//   method            POST (default), PUT or PATCH
//   path              where on that API, e.g. /alerts — {{values}} from the
//                     call work in it: /orders/{{order_id}}/events
//   send              what goes in the body:
//                       received  the call's data, exactly as it came (default)
//                       message   the design's words: { "text": "…" }
//                       both      { "text": "…", "data": { …the call… } }
//
// A design is needed only for `message` and `both`. An answer that is not
// 2xx fails the line, naming the status and the start of the answer.

var notify = require('../notify');
var apiCall = require('../apiCall');

var METHODS = ['POST', 'PUT', 'PATCH'];
var SENDS = ['received', 'message', 'both'];
var TIME_MS = 30000;

function refuse(message, code) {
  var err = new Error(message);
  err.code = code || 'API_INVALID';
  return err;
}

/** The path with {{values}} filled — each value made safe for an address (encoded). */
function pathOf(m, path, data) {
  var raw = String(path || '').trim();
  if (!raw) return '/';
  if (/^https?:\/\//i.test(raw)) throw refuse('The path is the part after the connection\'s address, e.g. /alerts — not a whole address.', 'API_PATH_INVALID');
  if (raw.indexOf('{{') === -1) return raw;
  var marks = [];
  var withMarks = raw.replace(/\{\{([^}]+)\}\}/g, function(all) { marks.push(all); return '\u0000' + (marks.length - 1) + '\u0000'; });
  return withMarks.replace(/\u0000(\d+)\u0000/g, function(all, i) {
    var one = m.fillText({ kind: m.TEXT_KIND, version: 1, id: 'path', name: 'path', text: marks[Number(i)] }, data).text;
    return encodeURIComponent(one);
  });
}

module.exports = notify.senderOf({
  name: 'api',
  label: 'API',
  kinds: ['xeplr-text'],
  designOptional: true,
  description: 'Hands the call on to another system\'s API, through a saved API connection.',
  inputSchema: [
    { name: 'connectionInfoId', type: 'string', order: 1, required: true, optionsFrom: 'apis',
      description: 'The saved API connection to call (Settings → Connections): its address and how it signs in.' },
    { name: 'method', type: 'string', order: 2, default: 'POST', options: METHODS,
      description: 'POST adds, PUT replaces, PATCH changes part.' },
    { name: 'path', type: 'string', order: 3,
      description: 'Where on that API, after its address, e.g. /alerts. {{values}} from the call work: /orders/{{order_id}}/events.' },
    { name: 'send', type: 'string', order: 4, default: 'received', options: SENDS,
      description: 'received: the call\'s data as it came; message: the design\'s words as { text }; both: { text, data }.' }
  ],
  send: async function(ctx) {
    var line = ctx.line || {};
    var data = ctx.data || {};
    if (!line.connection || typeof line.connection !== 'object') throw refuse('Choose the API connection to call.', 'API_NO_CONNECTION');
    var method = String(line.method || 'POST').toUpperCase();
    if (METHODS.indexOf(method) === -1) throw refuse('"' + line.method + '" is not a way to send. Ways: ' + METHODS.join(', ') + '.', 'API_METHOD_INVALID');
    var mode = String(line.send || 'received');
    if (SENDS.indexOf(mode) === -1) throw refuse('"' + line.send + '" is not what to send. Choices: ' + SENDS.join(', ') + '.', 'API_SEND_INVALID');
    if (mode !== 'received' && !ctx.message) throw refuse('Choose the message (a design) to send its words.', 'API_NO_MESSAGE');
    var m = await notify.messageModel('notify (api)');
    var path = pathOf(m, line.path, ctx.values || data);
    var body = mode === 'received' ? data : mode === 'message' ? { text: ctx.message.text } : { text: ctx.message.text, data: data };
    var r = await apiCall.send(line.connection, { method: method, path: path, body: body, bodyType: 'json' },
      { timeoutMs: TIME_MS, retries: 2, signal: ctx.signal });
    var answer = await apiCall.readBody(r.res);
    if (!r.res.ok) {
      var said = typeof answer === 'string' ? answer : JSON.stringify(answer);
      throw refuse(method + ' ' + r.url.pathname + ' answered ' + r.res.status + (said ? ': ' + said.slice(0, 300) : '') + '.', 'HTTP_' + r.res.status);
    }
    return { channel: method + ' ' + r.url.pathname, status: r.res.status };
  }
});

module.exports._pathOf = pathOf;
