// notify's whatsapp sender, run the way a workflow runs it — the connection id
// resolved by a host resolver, then runAction — against a real HTTP server on
// this machine that answers as Meta's WhatsApp Cloud API does (bearer token,
// /<phone number id>/messages, Meta's error bodies).
var test = require('node:test');
var assert = require('node:assert');
var http = require('node:http');

var actions = require('../../index');

var TEXT = { kind: 'xeplr-text', version: 1, id: 't1', name: 'Shipment update', text: 'Order {{order_id}} is {{status|upper}}.' };
var DATA = { order_id: 'A/42', status: 'delivered', customer: { phone: '+91 98765-43210', name: 'Asha' }, blank: '' };

var graph, base, calls = [], n = 0;

function metaError(res, status, code, message) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: { message: message, type: 'OAuthException', code: code, fbtrace_id: 'x' } }));
}

test.before(async function() {
  graph = http.createServer(function(req, res) {
    var body = '';
    req.on('data', function(c) { body += c; });
    req.on('end', function() {
      var call = { method: req.method, path: req.url, auth: req.headers.authorization || null, body: body ? JSON.parse(body) : null };
      calls.push(call);
      if (call.auth !== 'Bearer right') return metaError(res, 401, 190, 'Error validating access token.');
      var to = call.body && call.body.to;
      if (to === '15550000001') return metaError(res, 400, 131047, 'Re-engagement message');
      if (to === '15550000002') return metaError(res, 400, 131026, 'Message undeliverable');
      if (to === '15550000003') return metaError(res, 400, 10, 'Application does not have permission for this action');
      if (to === '15550000004') return metaError(res, 429, 130429, 'Rate limit hit');
      if (to === '15550000005') return metaError(res, 400, 100, 'Invalid parameter');
      if (to === '15550000006') { res.writeHead(502, { 'content-type': 'text/plain' }); return res.end('bad gateway'); }
      if (call.body.template && call.body.template.name === 'missing') return metaError(res, 404, 132001, 'Template name does not exist in the translation');
      n += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ messaging_product: 'whatsapp', contacts: [{ input: to, wa_id: to }], messages: [{ id: 'wamid.' + n }] }));
    });
  });
  await new Promise(function(r) { graph.listen(0, '127.0.0.1', r); });
  base = 'http://127.0.0.1:' + graph.address().port + '/v26.0';
  actions.register(actions.builtins.notify);
  actions.register(actions.builtins.notifyWhatsapp);
});

test.after(function() { graph.closeAllConnections(); graph.close(); });
test.beforeEach(function() { calls.length = 0; });

function resolver(id) {
  if (id === 'wa') return { baseUrl: base, auth: { type: 'bearer', token: 'right' }, phoneNumberId: '106540352242922' };
  if (id === 'wa-wrong') return { baseUrl: base, auth: { type: 'bearer', token: 'wrong' }, phoneNumberId: '106540352242922' };
  if (id === 'not-wa') return { baseUrl: base, auth: { type: 'bearer', token: 'right' } };
  return null;
}

async function run(lines) {
  var input = await actions.resolveConnections({ data: DATA, lines: lines }, resolver, 'Step notify');
  return actions.runAction({ name: 'notify', input: input, system: {} });
}

function said(r) {
  var out = {};
  r.output.lines.forEach(function(l) { out[l.label] = l.ok ? 'ok' : l.code + ': ' + l.error; });
  return out;
}

test('offered with what a line needs; no design needed', function() {
  var wa = actions.senders().find(function(x) { return x.name === 'whatsapp'; });
  assert.deepEqual([wa.label, wa.kinds, wa.designOptional], ['WhatsApp', ['xeplr-text'], true]);
  assert.deepEqual(wa.inputSchema.map(function(f) { return f.name; }), ['connectionInfoId', 'to', 'sendAs', 'templateName', 'templateLanguage', 'templateValues']);
});

test('a template to each number once, its values filled from the call', async function() {
  var r = await run([{ label: 'Customer', sender: 'whatsapp', connectionInfoId: 'wa',
    to: '{{customer.phone}}, 0091 9876543210; 15551234567',
    templateName: 'order_update', templateLanguage: 'en_US', templateValues: ['{{customer.name}}', 'Order {{order_id}}'] }]);
  assert.equal(r.status, 'success', r.error && r.error.message);
  assert.equal(calls.length, 2, 'the same number written two ways goes once');
  assert.deepEqual(calls[0], { method: 'POST', path: '/v26.0/106540352242922/messages', auth: 'Bearer right', body: {
    messaging_product: 'whatsapp', recipient_type: 'individual', to: '919876543210', type: 'template',
    template: { name: 'order_update', language: { code: 'en_US' }, components: [{ type: 'body', parameters: [{ type: 'text', text: 'Asha' }, { type: 'text', text: 'Order A/42' }] }] } } });
  assert.equal(calls[1].body.to, '15551234567');
  var line = r.output.lines[0];
  assert.equal(line.channel, 'WhatsApp 919876543210, 15551234567');
  assert.deepEqual(line.messages.map(function(m) { return m.to; }), ['919876543210', '15551234567']);
  assert.match(line.messages[0].id, /^wamid\./);
  assert.ok(!JSON.stringify(r.output).includes('right'), 'no token in what the run keeps');
});

test('text: the design\'s words; a template with no values sends no components', async function() {
  var r = await run([
    { label: 'Words', design: TEXT, sender: 'whatsapp', connectionInfoId: 'wa', to: '15551234567', sendAs: 'text' },
    { label: 'Plain template', sender: 'whatsapp', connectionInfoId: 'wa', to: '15551234567', templateName: 'hello_world' }
  ]);
  assert.equal(r.status, 'success', r.error && r.error.message);
  assert.deepEqual(calls[0].body.text, { body: 'Order A/42 is DELIVERED.', preview_url: false });
  assert.deepEqual(calls[1].body.template, { name: 'hello_world', language: { code: 'en' } });
});

test('each refusal says what is wrong, in words a person can act on', async function() {
  var r = await run([
    { label: 'No connection', sender: 'whatsapp', to: '15551234567', templateName: 'x' },
    { label: 'Not WhatsApp', sender: 'whatsapp', connectionInfoId: 'not-wa', to: '15551234567', templateName: 'x' },
    { label: 'Blank number', sender: 'whatsapp', connectionInfoId: 'wa', to: '{{blank}}', templateName: 'x' },
    { label: 'Empty number', sender: 'whatsapp', connectionInfoId: 'wa', to: ' ', templateName: 'x' },
    { label: 'Bad number', sender: 'whatsapp', connectionInfoId: 'wa', to: '98765, 15551234567', templateName: 'x' },
    { label: 'Odd sendAs', sender: 'whatsapp', connectionInfoId: 'wa', to: '15551234567', sendAs: 'sms' },
    { label: 'Text, no design', sender: 'whatsapp', connectionInfoId: 'wa', to: '15551234567', sendAs: 'text' },
    { label: 'No template', sender: 'whatsapp', connectionInfoId: 'wa', to: '15551234567' },
    { label: 'Bad template name', sender: 'whatsapp', connectionInfoId: 'wa', to: '15551234567', templateName: 'Order Update' },
    { label: 'Blank value', sender: 'whatsapp', connectionInfoId: 'wa', to: '15551234567', templateName: 'x', templateValues: ['{{blank}}'] },
    { label: 'Empty value', sender: 'whatsapp', connectionInfoId: 'wa', to: '15551234567', templateName: 'x', templateValues: [''] },
    { label: 'Wrong token', sender: 'whatsapp', connectionInfoId: 'wa-wrong', to: '15551234567', templateName: 'x' },
    { label: 'Window closed', design: TEXT, sender: 'whatsapp', connectionInfoId: 'wa', to: '15550000001', sendAs: 'text' },
    { label: 'Undeliverable', sender: 'whatsapp', connectionInfoId: 'wa', to: '15550000002', templateName: 'x' },
    { label: 'Permission', sender: 'whatsapp', connectionInfoId: 'wa', to: '15550000003', templateName: 'x' },
    { label: 'Slow down', sender: 'whatsapp', connectionInfoId: 'wa', to: '15550000004', templateName: 'x' },
    { label: 'Other', sender: 'whatsapp', connectionInfoId: 'wa', to: '15550000005', templateName: 'x' },
    { label: 'Missing template', sender: 'whatsapp', connectionInfoId: 'wa', to: '15551234567', templateName: 'missing' },
    { label: 'Not JSON', sender: 'whatsapp', connectionInfoId: 'wa', to: '15550000006', templateName: 'x' },
    { label: 'Partly', sender: 'whatsapp', connectionInfoId: 'wa', to: '15551234567, 15550000002', templateName: 'x' }
  ]);
  assert.equal(r.status, 'failed');
  assert.equal(r.error.code, 'NOTIFY_NOT_SENT');
  var s = said(r);
  assert.equal(s['No connection'], 'WHATSAPP_NO_CONNECTION: Choose the WhatsApp connection to send from.');
  assert.match(s['Not WhatsApp'], /^WHATSAPP_NO_CONNECTION: The connection has no phone number id/);
  assert.equal(s['Blank number'], 'WHATSAPP_NO_RECIPIENT: Who it goes to is empty (the value in "Send to" was blank in this call).');
  assert.equal(s['Empty number'], 'WHATSAPP_NO_RECIPIENT: Who it goes to is empty.');
  assert.match(s['Bad number'], /^WHATSAPP_BAD_NUMBER: Not a phone number with its country code: 98765\./);
  assert.match(s['Odd sendAs'], /^WHATSAPP_SEND_AS_INVALID: "sms" is not a way to send/);
  assert.equal(s['Text, no design'], 'WHATSAPP_NO_MESSAGE: Choose the message (a design) to send its words.');
  assert.match(s['No template'], /^WHATSAPP_NO_TEMPLATE: Choose the template/);
  assert.match(s['Bad template name'], /^WHATSAPP_NO_TEMPLATE: "Order Update" is not a template name/);
  assert.match(s['Blank value'], /^WHATSAPP_EMPTY_VALUE: Value 1 of the template is empty \(it was blank in this call\)/);
  assert.match(s['Empty value'], /^WHATSAPP_EMPTY_VALUE: Value 1 of the template is empty: /);
  assert.match(s['Wrong token'], /^WHATSAPP_TOKEN: 15551234567: Meta refused the token/);
  assert.match(s['Window closed'], /^WHATSAPP_WINDOW_CLOSED: .*send as template/);
  assert.match(s.Undeliverable, /^WHATSAPP_UNDELIVERABLE: .*may not be on WhatsApp/);
  assert.match(s.Permission, /^WHATSAPP_PERMISSION: .*whatsapp_business_messaging/);
  assert.match(s['Slow down'], /^WHATSAPP_SLOW_DOWN: /);
  assert.match(s.Other, /^WHATSAPP_REFUSED: 15550000005: WhatsApp refused: Invalid parameter/);
  assert.match(s['Missing template'], /^WHATSAPP_TEMPLATE: .*Check its name, language/);
  assert.match(s['Not JSON'], /GATEWAY|502|UNREACHABLE|bad gateway/i);
  assert.match(s.Partly, /^WHATSAPP_UNDELIVERABLE: 15550000002: .* Already sent to 15551234567\.$/);
  var tries = calls.filter(function(c) { return c.body && c.body.to === '15550000006'; }).length;
  assert.equal(tries, 1, 'never tried again: a second try could send the message twice');
});

test('too many numbers; how a number is read', async function() {
  var many = []; for (var i = 0; i < 51; i++) many.push('1555' + String(1000000 + i));
  var r = await run([{ label: 'Many', sender: 'whatsapp', connectionInfoId: 'wa', to: many.join(','), templateName: 'x' }]);
  assert.equal(r.output.lines[0].code, 'WHATSAPP_TOO_MANY');
  assert.equal(calls.length, 0);
  var numberOf = actions.builtins.notifyWhatsapp._numberOf;
  assert.equal(numberOf('+1 (555) 123-4567'), '15551234567');
  assert.equal(numberOf('0044 20 7946 0958'), '442079460958');
  assert.equal(numberOf('09876543210'), null, 'a leading 0 is a local number, not a country code');
  assert.equal(numberOf(''), null);
});
