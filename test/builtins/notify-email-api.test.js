// notify's email and api senders: one call, several actions. Run the way a
// workflow runs it — connection ids resolved by a host resolver, then
// runAction. Mail goes through this install's own sender (@xeplr/utils) to a
// real SMTP server on this machine; the other system is a real HTTP server on
// this machine that wants a bearer token.
var test = require('node:test');
var assert = require('node:assert');
var http = require('node:http');
var net = require('node:net');

var actions = require('../../index');

var TEXT = { kind: 'xeplr-text', version: 1, id: 't1', name: 'Shipment update', text: 'Order {{order_id}} is {{status|upper}}.\n\nFrom <b>{{who}}</b>' };
var DATA = { order_id: 'A/42', status: 'delivered', who: 'Asha & Co', customer: { email: 'asha@example.com' }, blank: '' };

var api, apiBase, calls = [], smtp, mails = [];

function smtpServer() {
  return new Promise(function(resolve) {
    var srv = net.createServer(function(socket) {
      var inData = false, buf = '';
      socket.write('220 test ESMTP\r\n');
      socket.on('data', function(chunk) {
        buf += String(chunk);
        var i;
        while ((i = buf.indexOf('\r\n')) !== -1) {
          var line = buf.slice(0, i); buf = buf.slice(i + 2);
          if (inData) { if (line === '.') { inData = false; socket.write('250 queued\r\n'); } else mails[mails.length - 1] += line + '\n'; continue; }
          if (/^(EHLO|HELO)/i.test(line)) socket.write('250-test\r\n250 OK\r\n');
          else if (/^DATA/i.test(line)) { inData = true; mails.push(''); socket.write('354 go on\r\n'); }
          else if (/^QUIT/i.test(line)) { socket.write('221 bye\r\n'); socket.end(); }
          else socket.write('250 OK\r\n');
        }
      });
    });
    srv.listen(0, '127.0.0.1', function() { resolve(srv); });
  });
}

var plain = function(m) { return m.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/g, function(x, h) { return String.fromCharCode(parseInt(h, 16)); }); };
var header = function(m, name) { var h = m.split('\n\n')[0].replace(/\n[ \t]+/g, ' '); var r = new RegExp('^' + name + ': (.*)$', 'mi').exec(h); return r && r[1]; };

test.before(async function() {
  api = http.createServer(function(req, res) {
    var body = '';
    req.on('data', function(c) { body += c; });
    req.on('end', function() {
      var call = { method: req.method, path: req.url, auth: req.headers.authorization || null, type: req.headers['content-type'] || null, body: body ? JSON.parse(body) : null };
      calls.push(call);
      if (call.auth !== 'Bearer right') { res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{"error":"who are you"}'); }
      if (req.url.indexOf('/v1/broken') === 0) { res.writeHead(422, { 'content-type': 'application/json' }); return res.end('{"error":"order_id is not known"}'); }
      res.writeHead(req.method === 'POST' ? 201 : 200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise(function(r) { api.listen(0, '127.0.0.1', r); });
  apiBase = 'http://127.0.0.1:' + api.address().port;
  smtp = await smtpServer();
  require('@xeplr/utils/lib/email').configureEmail({ provider: 'smtp', smtp: { host: '127.0.0.1', port: smtp.address().port, secure: false, ignoreTLS: true, from: 'notifier@example.com' } });
  actions.register(actions.builtins.notify);
  actions.register(actions.builtins.notifyEmail);
  actions.register(actions.builtins.notifyApi);
});

test.after(function() {
  api.closeAllConnections();
  api.close();
  smtp.close();
});

test.beforeEach(function() { calls.length = 0; mails.length = 0; });

function resolver(id) {
  if (id === 'orders-api') return { baseUrl: apiBase + '/v1', auth: { type: 'bearer', token: 'right' } };
  if (id === 'wrong-api') return { baseUrl: apiBase + '/v1', auth: { type: 'bearer', token: 'wrong' } };
  return null;
}

async function run(input) {
  var callInput = await actions.resolveConnections(input, resolver, 'Step notify');
  return actions.runAction({ name: 'notify', input: callInput, system: {} });
}

test('built in: the email and api senders, offered with what a line needs', function() {
  var all = actions.senders();
  var email = all.find(function(x) { return x.name === 'email'; });
  var apiSender = all.find(function(x) { return x.name === 'api'; });
  assert.deepEqual([email.label, email.kinds, email.designOptional], ['Email', ['xeplr-text'], false]);
  assert.deepEqual(email.inputSchema.map(function(f) { return f.name; }), ['to', 'subject']);
  assert.deepEqual([apiSender.label, apiSender.designOptional], ['API', true]);
  assert.deepEqual(apiSender.inputSchema.map(function(f) { return f.name; }), ['connectionInfoId', 'method', 'path', 'send']);
  assert.equal(apiSender.inputSchema[0].optionsFrom, 'apis');
});

test('one call, three actions: an email, the call handed on as received, and the words to another path', async function() {
  var r = await run({ data: DATA, lines: [
    { label: 'Tell the customer', design: TEXT, sender: 'email', to: '{{customer.email}}, ops@example.com; ops@example.com', subject: 'Order {{order_id}}\nis {{status}}' },
    { label: 'Orders system', sender: 'api', connectionInfoId: 'orders-api', path: '/orders/{{order_id}}/events' },
    { label: 'Chat bot', design: TEXT, sender: 'api', connectionInfoId: 'orders-api', method: 'put', path: '/say', send: 'both' }
  ] });
  assert.equal(r.status, 'success', r.error && r.error.message);
  assert.deepEqual({ sent: r.output.sent, failed: r.output.failed }, { sent: 3, failed: 0 });

  // The email: each address once, the subject on one line, the words as text and as escaped HTML.
  assert.equal(mails.length, 1);
  var mail = plain(mails[0]);
  assert.equal(header(mail, 'To'), 'asha@example.com, ops@example.com');
  assert.equal(header(mail, 'Subject'), 'Order A/42 is delivered');
  assert.match(mail, /Order A\/42 is DELIVERED\./);
  assert.match(mail, /From &lt;b&gt;Asha &amp; Co&lt;\/b&gt;/, 'a value is never markup');
  assert.match(mail, /<p style="margin:0 0 12px">Order A\/42 is DELIVERED\.<\/p>/);
  assert.equal(r.output.lines[0].channel, 'asha@example.com, ops@example.com');

  // The call as received, the {{value}} in the path made safe for an address.
  assert.deepEqual(calls[0], { method: 'POST', path: '/v1/orders/A%2F42/events', auth: 'Bearer right', type: 'application/json', body: DATA });
  assert.deepEqual([r.output.lines[1].channel, r.output.lines[1].status], ['POST /v1/orders/A%2F42/events', 201]);
  assert.equal(r.output.lines[1].design, undefined, 'no design needed to hand the call on');

  // The words and the call together.
  assert.equal(calls[1].method, 'PUT');
  assert.deepEqual(calls[1].body, { text: 'Order A/42 is DELIVERED.\n\nFrom <b>Asha & Co</b>', data: DATA });
  assert.ok(!JSON.stringify(r.output).includes('right'), 'no token in what the run keeps');
});

test('the ids the call\'s address carried (mtId1–mtId4) sit beside its values: designs, only-when, a path; the call itself is posted as received', async function() {
  var FOR = { kind: 'xeplr-text', version: 1, id: 't2', name: 'For a store', text: '{{mtId1}} / {{mtId2}}: order {{order_id}}' };
  var mt = { mtId1: 'acme', mtId2: 'store-7', mtId3: '', other: 'ignored', mtId4: { no: 'objects' } };
  var r = await run({ data: Object.assign({}, DATA, { mtId2: 'from the body' }), mt: mt, lines: [
    { label: 'Mail', design: FOR, sender: 'email', to: 'ops@example.com', subject: 'For {{mtId1}}' },
    { label: 'Hand on', sender: 'api', connectionInfoId: 'orders-api', path: '/stores/{{mtId2}}/events' },
    { label: 'Only store-7', design: FOR, sender: 'api', connectionInfoId: 'orders-api', path: '/seven', send: 'message', when: [{ field: 'mtId2', op: 'eq', value: 'store-7' }] },
    { label: 'Only store-8', design: FOR, sender: 'api', connectionInfoId: 'orders-api', path: '/eight', send: 'message', when: [{ field: 'mtId2', op: 'eq', value: 'store-8' }] }
  ] });
  assert.equal(r.status, 'success', r.error && r.error.message);
  assert.deepEqual({ sent: r.output.sent, skipped: r.output.skipped }, { sent: 3, skipped: 1 });
  var mail = plain(mails[0]);
  assert.equal(header(mail, 'Subject'), 'For acme');
  assert.match(mail, /acme \/ store-7: order A\/42/, 'the address wins over a field of the same name in the call');
  assert.equal(calls[0].path, '/v1/stores/store-7/events');
  assert.deepEqual(calls[0].body, Object.assign({}, DATA, { mtId2: 'from the body' }), 'posted as received: nothing of the address added');
  assert.deepEqual([calls[1].path, calls[1].body], ['/v1/seven', { text: 'acme / store-7: order A/42' }]);
  assert.equal(calls.length, 2);
});

test('a line that fails does not stop the others; each refusal says what is wrong', async function() {
  var r = await run({ data: DATA, lines: [
    { label: 'Bad address', design: TEXT, sender: 'email', to: 'asha@, {{customer.email}}', subject: 'Hi' },
    { label: 'Blank address', design: TEXT, sender: 'email', to: '{{blank}}', subject: 'Hi' },
    { label: 'Blank subject', design: TEXT, sender: 'email', to: 'a@example.com', subject: '{{blank}}' },
    { label: 'No design', sender: 'email', to: 'a@example.com', subject: 'Hi' },
    { label: 'Refused', sender: 'api', connectionInfoId: 'orders-api', path: '/broken' },
    { label: 'Wrong token', sender: 'api', connectionInfoId: 'wrong-api', path: '/x' },
    { label: 'Words, no design', sender: 'api', connectionInfoId: 'orders-api', send: 'message' },
    { label: 'Whole address', sender: 'api', connectionInfoId: 'orders-api', path: 'https://elsewhere.example/x' },
    { label: 'No connection', sender: 'api', path: '/x' },
    { label: 'GET', sender: 'api', connectionInfoId: 'orders-api', method: 'GET' },
    { label: 'Odd send', sender: 'api', connectionInfoId: 'orders-api', send: 'all' },
    { label: 'Fine', sender: 'api', connectionInfoId: 'orders-api', path: '/ok' }
  ] });
  assert.equal(r.status, 'failed');
  assert.equal(r.error.code, 'NOTIFY_PARTLY_SENT');
  var said = {};
  r.output.lines.forEach(function(l) { said[l.label] = l.ok ? 'ok' : l.code + ': ' + l.error; });
  assert.equal(said['Bad address'], 'EMAIL_BAD_ADDRESS: Not an email address: asha@.');
  assert.equal(said['Blank address'], 'EMAIL_NO_RECIPIENT: Who it goes to is empty (the value in "Send to" was blank in this call).');
  assert.equal(said['Blank subject'], 'EMAIL_NO_SUBJECT: The subject is empty (its values were blank in this call).');
  assert.equal(said['No design'], 'NOTIFY_INVALID: Choose the message to send (a design).');
  assert.equal(said.Refused, 'HTTP_422: POST /v1/broken answered 422: {"error":"order_id is not known"}.');
  assert.match(said['Wrong token'], /^HTTP_401: POST \/v1\/x answered 401/);
  assert.equal(said['Words, no design'], 'API_NO_MESSAGE: Choose the message (a design) to send its words.');
  assert.match(said['Whole address'], /^API_PATH_INVALID: /);
  assert.equal(said['No connection'], 'API_NO_CONNECTION: Choose the API connection to call.');
  assert.match(said.GET, /^API_METHOD_INVALID: "GET" is not a way to send/);
  assert.match(said['Odd send'], /^API_SEND_INVALID: /);
  assert.equal(said.Fine, 'ok');
  assert.equal(mails.length, 0, 'no mail went out');
  assert.match(r.error.message, /Line 1 \(Bad address\): Not an email address/);
});

test('email: at most 50 addresses; the HTML keeps paragraphs and line breaks', async function() {
  var many = []; for (var i = 0; i < 51; i++) many.push('p' + i + '@example.com');
  var r = await run({ data: DATA, lines: [{ design: TEXT, sender: 'email', to: many.join(','), subject: 'Hi' }] });
  assert.equal(r.output.lines[0].code, 'EMAIL_TOO_MANY');
  assert.equal(actions.builtins.notifyEmail._htmlOf('a\nb\n\nc'), '<p style="margin:0 0 12px">a<br>b</p><p style="margin:0 0 12px">c</p>');
});
