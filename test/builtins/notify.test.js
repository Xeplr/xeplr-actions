// notify: a design (text or Slack), filled with data, posted by the sender
// each line names — senders are functions registered as plugins. Run the way
// a workflow runs it: connection ids resolved by a host resolver
// (resolveConnections), then runAction. Slack is a real HTTP server on this
// machine answering as Slack's Web API and hooks.slack.com do — never Slack.
var test = require('node:test');
var assert = require('node:assert');
var http = require('node:http');

var actions = require('../../index');

var TEXT = { kind: 'xeplr-text', version: 1, id: 't1', name: 'Shipment update', text: 'Order {{order_id}} is {{status|upper}} — {{who}}' };
var SLACK = {
  kind: 'xeplr-slack', version: 1, id: 's1', name: 'Shipment card', text: 'Order {{order_id}}',
  blocks: [{ id: 'b1', type: 'header', props: { text: 'Order {{order_id}}' } }]
};

var server, base, seen = [], answer = null;

test.before(async function() {
  server = http.createServer(function(req, res) {
    var body = '';
    req.on('data', function(c) { body += c; });
    req.on('end', function() {
      var call = { path: req.url, auth: req.headers.authorization || null, body: body ? JSON.parse(body) : null };
      seen.push(call);
      var a = answer && answer(call);
      if (a) { res.writeHead(a.status, { 'content-type': a.type || 'application/json' }); return res.end(a.body); }
      if (req.url.indexOf('/services/') === 0) { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('ok'); }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, channel: call.body.channel, ts: '1765440000.0002' }));
    });
  });
  await new Promise(function(r) { server.listen(0, '127.0.0.1', r); });
  base = 'http://127.0.0.1:' + server.address().port;
  actions.register(actions.builtins.notify);
  actions.register(actions.builtins.notifySlack);
});

test.after(function() {
  server.closeAllConnections();
  server.close();
});

test.beforeEach(function() { seen.length = 0; answer = null; });

function resolver(id) {
  if (id === 'bot1') return { postsWith: 'bot', token: 'xoxb-1', endpoint: base };
  if (id === 'hook1') return { postsWith: 'webhook', webhookUrl: base + '/services/T1/B1/x', origin: base };
  return null;
}

async function run(input) {
  var callInput = await actions.resolveConnections(input, resolver, 'Step notify');
  return actions.runAction({ name: 'notify', input: callInput, system: {} });
}

var DATA = { order_id: 42, status: 'delivered', who: 'Asha <!channel> & Co' };

test('built in: the step and the Slack sender', function() {
  assert.equal(actions.builtins.notify.name, 'notify');
  assert.equal(actions.builtins.notifySlack.event, 'notify');
  var s = actions.senders().find(function(x) { return x.name === 'slack'; });
  assert.ok(s, 'slack is a sender');
  assert.deepEqual(s.kinds, ['xeplr-text', 'xeplr-slack']);
  assert.ok(s.inputSchema.some(function(f) { return f.name === 'connectionInfoId'; }));
});

test('a text design by a bot: the words filled, escaped for Slack, into the channel', async function() {
  var r = await run({ data: DATA, lines: [{ label: 'Shipping', design: TEXT, sender: 'slack', connectionInfoId: 'bot1', channel: '#shipments' }] });
  assert.equal(r.status, 'success', r.error && r.error.message);
  assert.deepEqual({ sent: r.output.sent, failed: r.output.failed }, { sent: 1, failed: 0 });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].path, '/chat.postMessage');
  assert.equal(seen[0].body.channel, 'shipments');
  assert.equal(seen[0].body.text, 'Order 42 is DELIVERED — Asha &lt;!channel&gt; &amp; Co', 'a value never pings a channel');
  assert.equal(r.output.lines[0].ts, '1765440000.0002');
  assert.ok(!JSON.stringify(r.output).includes('xoxb-1'), 'no token in what the run keeps');
});

test('a Slack design through the same sender, by a webhook', async function() {
  var r = await run({ data: DATA, lines: [{ design: SLACK, sender: 'slack', connectionInfoId: 'hook1' }] });
  assert.equal(r.status, 'success', r.error && r.error.message);
  assert.equal(seen[0].path, '/services/T1/B1/x');
  assert.equal(seen[0].body.blocks[0].text.text, 'Order 42');
  assert.equal(seen[0].body.problems, undefined, 'the designer\'s notes are not posted');
});

test('several lines, each its own "only when"', async function() {
  var r = await run({ data: DATA, lines: [
    { label: 'Delivered', design: TEXT, sender: 'slack', connectionInfoId: 'bot1', channel: 'C1', when: [{ field: 'status', op: 'eq', value: 'delivered' }] },
    { label: 'RTO', design: TEXT, sender: 'slack', connectionInfoId: 'hook1', when: [{ field: 'status', op: 'eq', value: 'rto' }] }
  ] });
  assert.equal(r.status, 'success');
  assert.deepEqual(r.output.lines.map(function(l) { return [l.label, Boolean(l.skipped)]; }), [['Delivered', false], ['RTO', true]]);
  assert.equal(seen.length, 1);
});

test('a sender registered as a plugin is used by its name, with the filled message and the line', async function() {
  var got = [];
  actions.registerSender({
    name: 'test-sms', label: 'Text message', kinds: ['xeplr-text'],
    inputSchema: [{ name: 'to', type: 'string' }],
    send: async function(ctx) { got.push(ctx); return { channel: ctx.line.to }; }
  });
  assert.ok(actions.senders().some(function(s) { return s.name === 'test-sms' && s.label === 'Text message'; }));
  var r = await run({ data: DATA, lines: [{ design: TEXT, sender: 'test-sms', to: '+910000000000' }] });
  assert.equal(r.status, 'success', r.error && r.error.message);
  assert.equal(got.length, 1);
  assert.equal(got[0].message.text, 'Order 42 is DELIVERED — Asha <!channel> & Co', 'a plugin gets the plain words; it escapes for where it posts');
  assert.equal(got[0].design.id, 't1');
  assert.equal(r.output.lines[0].channel, '+910000000000');
  // A design it does not post is refused before it is called.
  r = await run({ data: DATA, lines: [{ design: SLACK, sender: 'test-sms', to: 'x' }] });
  assert.match(r.output.lines[0].error, /cannot post a xeplr-slack design/);
  assert.equal(got.length, 1);
});

test('registerSender refuses what cannot work', function() {
  assert.throws(function() { actions.registerSender({ name: 'Bad Name', kinds: ['xeplr-text'], send: function() {} }); }, /lower-case/);
  assert.throws(function() { actions.registerSender({ name: 'x', kinds: ['xeplr-text'] }); }, /send/);
  assert.throws(function() { actions.registerSender({ name: 'x', send: function() {} }); }, /kinds/);
});

test('a line that fails does not stop the others; the step fails naming it', async function() {
  answer = function(call) { return call.path === '/chat.postMessage' ? { status: 200, body: JSON.stringify({ ok: false, error: 'not_in_channel' }) } : null; };
  var r = await run({ data: DATA, lines: [
    { label: 'Shipping', design: TEXT, sender: 'slack', connectionInfoId: 'bot1', channel: 'C1' },
    { label: 'Ops', design: TEXT, sender: 'slack', connectionInfoId: 'hook1' }
  ] });
  assert.equal(r.status, 'failed');
  assert.equal(r.error.code, 'NOTIFY_PARTLY_SENT');
  assert.match(r.error.message, /Line 1 \(Shipping\)/);
  assert.deepEqual({ sent: r.output.sent, failed: r.output.failed }, { sent: 1, failed: 1 });
  assert.equal(seen.length, 2);
});

test('refusals said plainly; nothing posted', async function() {
  var r = await run({ data: DATA });
  assert.match(r.error.message, /Add a line/);
  r = await run({ data: DATA, lines: [{ design: TEXT, sender: 'pigeon', connectionInfoId: 'bot1', channel: 'C1' }] });
  assert.equal(r.output.lines[0].code, 'SENDER_NOT_FOUND');
  r = await run({ data: DATA, lines: [{ sender: 'slack', connectionInfoId: 'bot1', channel: 'C1' }] });
  assert.match(r.output.lines[0].error, /Choose the message/);
  r = await run({ data: DATA, lines: [{ design: Object.assign({}, TEXT, { text: '' }), sender: 'slack', connectionInfoId: 'bot1', channel: 'C1' }] });
  assert.equal(r.output.lines[0].code, 'TEXT_INVALID');
  r = await run({ data: DATA, lines: [{ design: { kind: 'xeplr-email' }, sender: 'slack', connectionInfoId: 'bot1', channel: 'C1' }] });
  assert.match(r.output.lines[0].error, /cannot post a xeplr-email/);
  r = await run({ data: DATA, lines: [{ design: TEXT, sender: 'slack', connectionInfoId: 'bot1' }] });
  assert.equal(r.output.lines[0].code, 'CHANNEL_MISSING');
  await assert.rejects(run({ data: DATA, lines: [{ design: TEXT, sender: 'slack', connectionInfoId: 'gone' }] }), /connectionInfoId, lines 1/);
  assert.equal(seen.length, 0);
});

test('stopping the step stops the post', async function() {
  answer = function() { return { status: 429, body: '', type: 'text/plain' }; };
  var ctl = new AbortController();
  setTimeout(function() { ctl.abort(new Error('Nobody is waiting')); }, 100).unref();
  var input = await actions.resolveConnections({ data: DATA, lines: [{ design: TEXT, sender: 'slack', connectionInfoId: 'bot1', channel: 'C1' }] }, resolver);
  var t0 = Date.now();
  var r = await actions.runAction({ name: 'notify', input: input, system: { signal: ctl.signal } });
  assert.equal(r.status, 'failed');
  assert.match(r.error.message, /Nobody is waiting/);
  assert.ok(Date.now() - t0 < 5000);
});
