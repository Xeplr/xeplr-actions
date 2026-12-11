// slack-send: a whole Slack design, filled with data, posted — through a bot
// or a webhook, one message or several lines, each with its own "only when".
// Run the way a workflow runs it: connection ids resolved by a host resolver
// (resolveConnections), then runAction. Slack is a real HTTP server on this
// machine answering as Slack's Web API and hooks.slack.com do — never Slack.
var test = require('node:test');
var assert = require('node:assert');
var http = require('node:http');

var actions = require('../../index');
var slackSend = require('../../lib/builtins/slack-send');

var DESIGN = {
  kind: 'xeplr-slack', version: 1, id: 'd1', name: 'Shipment update', text: 'Order {{order_id}}: {{status}}',
  blocks: [
    { id: 'b1', type: 'header', props: { text: 'Order {{order_id}}' } },
    { id: 'b2', type: 'text', props: { text: '*{{status}}* by {{courier}} <script>' } }
  ]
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
      res.end(JSON.stringify({ ok: true, channel: call.body.channel, ts: '1765440000.0001' }));
    });
  });
  await new Promise(function(r) { server.listen(0, '127.0.0.1', r); });
  base = 'http://127.0.0.1:' + server.address().port;
  actions.register(slackSend);
});

test.after(function() {
  server.closeAllConnections();
  server.close();
});

test.beforeEach(function() { seen.length = 0; answer = null; });

// What @xeplr/connections' slack type hands a step, by saved id.
function resolver(id) {
  if (id === 'bot1') return { postsWith: 'bot', token: 'xoxb-1', endpoint: base };
  if (id === 'hook1') return { postsWith: 'webhook', webhookUrl: base + '/services/T1/B1/x', origin: base };
  return null;
}

async function run(input) {
  var callInput = await actions.resolveConnections(input, resolver, 'Step send');
  return actions.runAction({ name: 'slack-send', input: callInput, system: {} });
}

test('it is a built-in', function() {
  assert.strictEqual(actions.builtins.slackSend, slackSend);
});

test('one message, by a bot: the design filled with data (escaped), into the channel', async function() {
  var r = await run({ slackConnectionInfoId: 'bot1', channel: '#shipments', message: DESIGN, data: { order_id: 42, status: 'Delivered', courier: 'Delhivery' } });
  assert.equal(r.status, 'success', r.error && r.error.message);
  assert.deepEqual({ sent: r.output.sent, skipped: r.output.skipped, failed: r.output.failed }, { sent: 1, skipped: 0, failed: 0 });
  assert.equal(r.output.lines[0].ts, '1765440000.0001');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].path, '/chat.postMessage');
  assert.equal(seen[0].auth, 'Bearer xoxb-1');
  assert.equal(seen[0].body.channel, 'shipments');
  assert.equal(seen[0].body.text, 'Order 42: Delivered');
  assert.equal(seen[0].body.blocks[0].text.text, 'Order 42');
  assert.match(seen[0].body.blocks[1].text.text, /Delivered/);
  assert.match(seen[0].body.blocks[1].text.text, /&lt;script&gt;/, 'a value never becomes Slack markup');
});

test('one message, by a webhook: no channel needed, no token sent', async function() {
  var r = await run({ slackConnectionInfoId: 'hook1', message: DESIGN, data: { order_id: 7, status: 'RTO', courier: 'X' } });
  assert.equal(r.status, 'success', r.error && r.error.message);
  assert.equal(r.output.lines[0].postsWith, 'webhook');
  assert.equal(seen[0].path, '/services/T1/B1/x');
  assert.equal(seen[0].auth, null);
  assert.equal(seen[0].body.text, 'Order 7: RTO');
});

test('only when: rules that do not hold post nothing, and say skipped', async function() {
  var r = await run({ slackConnectionInfoId: 'bot1', channel: 'C1', message: DESIGN, data: { status: 'In transit' }, when: [{ field: 'status', op: 'eq', value: 'Delivered' }] });
  assert.equal(r.status, 'success');
  assert.deepEqual({ sent: r.output.sent, skipped: r.output.skipped }, { sent: 0, skipped: 1 });
  assert.equal(seen.length, 0);
});

test('several lines: each its own connection, channel and rules, the same data', async function() {
  var r = await run({
    data: { order_id: 9, status: 'Delivered', courier: 'BlueDart' },
    lines: [
      { label: 'Shipping', slackConnectionInfoId: 'bot1', channel: 'C1', message: DESIGN, when: [{ field: 'status', op: 'eq', value: 'Delivered' }] },
      { label: 'Ops', slackConnectionInfoId: 'hook1', message: DESIGN, when: [{ field: 'status', op: 'eq', value: 'RTO' }] },
      { label: 'Everything', slackConnectionInfoId: 'hook1', message: DESIGN }
    ]
  });
  assert.equal(r.status, 'success', r.error && r.error.message);
  assert.deepEqual({ sent: r.output.sent, skipped: r.output.skipped, failed: r.output.failed }, { sent: 2, skipped: 1, failed: 0 });
  assert.deepEqual(r.output.lines.map(function(l) { return [l.label, Boolean(l.skipped)]; }), [['Shipping', false], ['Ops', true], ['Everything', false]]);
  assert.deepEqual(seen.map(function(s) { return s.path; }), ['/chat.postMessage', '/services/T1/B1/x']);
  assert.ok(!JSON.stringify(r.output).includes('xoxb-1'), 'no token in what the run keeps');
});

test('a line that fails does not stop the others; the step fails naming it, and keeps what each did', async function() {
  answer = function(call) { return call.path === '/chat.postMessage' ? { status: 200, body: JSON.stringify({ ok: false, error: 'not_in_channel' }) } : null; };
  var r = await run({
    data: { order_id: 1, status: 'Delivered', courier: 'X' },
    lines: [
      { label: 'Shipping', slackConnectionInfoId: 'bot1', channel: 'C1', message: DESIGN },
      { label: 'Ops', slackConnectionInfoId: 'hook1', message: DESIGN }
    ]
  });
  assert.equal(r.status, 'failed');
  assert.equal(r.error.code, 'SLACK_PARTLY_SENT');
  assert.match(r.error.message, /Line 1 \(Shipping\): The bot is not in that channel/);
  assert.deepEqual({ sent: r.output.sent, failed: r.output.failed }, { sent: 1, failed: 1 });
  assert.equal(seen.length, 2, 'the second line was still sent');
});

test('refusals said plainly: no message, not a design, a broken design, both message and lines, a gone connection', async function() {
  var r = await run({ slackConnectionInfoId: 'bot1', channel: 'C1' });
  assert.match(r.error.message, /Which message\?/);
  r = await run({ slackConnectionInfoId: 'bot1', channel: 'C1', message: { kind: 'xeplr-email' } });
  assert.match(r.output.lines[0].error, /not a Slack message design/);
  r = await run({ slackConnectionInfoId: 'bot1', channel: 'C1', message: Object.assign({}, DESIGN, { blocks: [{ id: 'x', type: 'header', props: { text: '' } }] }) });
  assert.equal(r.status, 'failed');
  r = await run({ message: DESIGN, lines: [{ message: DESIGN }] });
  assert.match(r.error.message, /either one message or lines/);
  r = await run({ slackConnectionInfoId: 'bot1', message: DESIGN, data: {} });
  assert.match(r.output.lines[0].error, /Choose the channel/);
  await assert.rejects(run({ slackConnectionInfoId: 'gone', channel: 'C1', message: DESIGN }), /could not be resolved/);
  await assert.rejects(run({ data: {}, lines: [{ slackConnectionInfoId: 'gone', message: DESIGN }] }), /slackConnectionInfoId, lines 1/);
  assert.equal(seen.length, 0, 'nothing was posted');
});

test('stopping the step stops the post', async function() {
  answer = function() { return { status: 429, body: '', type: 'text/plain' }; };
  var ctl = new AbortController();
  setTimeout(function() { ctl.abort(new Error('Nobody is waiting')); }, 100).unref();
  var input = await actions.resolveConnections({ slackConnectionInfoId: 'bot1', channel: 'C1', message: DESIGN, data: {} }, resolver);
  var t0 = Date.now();
  var r = await actions.runAction({ name: 'slack-send', input: input, system: { signal: ctl.signal } });
  assert.equal(r.status, 'failed');
  assert.match(r.error.message, /Nobody is waiting/);
  assert.ok(Date.now() - t0 < 5000);
});
