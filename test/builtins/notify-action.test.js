// notify's `action` sender: the whole call handed to an action the app
// registered for calls (event 'call'), which decides what to do with it.
// The action here keeps what it was given, so the test proves the call
// reached it whole.
var test = require('node:test');
var assert = require('node:assert');

var actions = require('../../index');

var CALL = { awb: 'X1', current_status: 'DELIVERED', scans: [{ at: '2026-12-20T10:00:00Z', where: 'Pune' }], customer: { phone: '9198' } };
var kept = [];

test.before(function() {
  actions.register(actions.builtins.notify);
  actions.register(actions.builtins.notifyAction);
  actions.register({ name: 'save-shipment-event', label: 'Save shipment updates', event: 'call', description: 'Keeps each courier update.',
    execute: async function(ctx) {
      kept.push({ data: ctx.data, line: ctx.line.label, signal: Boolean(ctx.signal), log: typeof ctx.log });
      return { saved: 1, awb: ctx.data.awb };
    } });
  actions.register({ name: 'refuse-unknown-courier', event: 'call',
    execute: async function(ctx) {
      if (ctx.data.courier !== 'known') { var e = new Error('Courier not known: ' + ctx.data.courier); e.code = 'COURIER_UNKNOWN'; throw e; }
      return undefined;
    } });
  actions.register({ name: 'a-screen-function', event: 'beforeSave', execute: async function() { return 'never'; } });
  actions.register({ name: 'a-step', execute: async function() { return 'never'; } });
});

test.beforeEach(function() { kept.length = 0; });

async function run(lines, data, system) {
  return actions.runAction({ name: 'notify', input: { data: data === undefined ? CALL : data, lines: lines }, system: system || {} });
}

test('offered: only actions written for calls, by their label', function() {
  var calls = actions.callActions();
  assert.deepEqual(calls.filter(function(a) { return a.name !== 'refuse-unknown-courier'; }),
    [{ name: 'save-shipment-event', label: 'Save shipment updates', description: 'Keeps each courier update.' }]);
  assert.deepEqual(calls.find(function(a) { return a.name === 'refuse-unknown-courier'; }), { name: 'refuse-unknown-courier', label: 'refuse-unknown-courier', description: '' });
  var sender = actions.senders().find(function(s) { return s.name === 'action'; });
  assert.deepEqual([sender.label, sender.designOptional, sender.inputSchema.map(function(f) { return f.name; })], ['Run an action', true, ['actionName']]);
  assert.equal(sender.inputSchema[0].optionsFrom, 'callActions');
});

test('the whole call reaches the action, exactly as it came; its answer is kept on the line', async function() {
  var r = await run([{ label: 'Keep it', sender: 'action', actionName: 'save-shipment-event' }], undefined, { signal: new AbortController().signal });
  assert.equal(r.status, 'success', r.error && r.error.message);
  assert.deepEqual(kept, [{ data: CALL, line: 'Keep it', signal: true, log: 'function' }]);
  assert.deepEqual([r.output.lines[0].channel, r.output.lines[0].output], ['Save shipment updates', { saved: 1, awb: 'X1' }]);
});

test('only when: the action runs only for the calls asked for', async function() {
  var r = await run([{ sender: 'action', actionName: 'save-shipment-event', when: [{ field: 'current_status', op: 'eq', value: 'RTO' }] }]);
  assert.equal(r.output.skipped, 1);
  assert.equal(kept.length, 0);
});

test('an action that refuses fails its line; the others still run; each refusal says what is wrong', async function() {
  var r = await run([
    { label: 'Refuses', sender: 'action', actionName: 'refuse-unknown-courier' },
    { label: 'Nothing chosen', sender: 'action' },
    { label: 'Not registered', sender: 'action', actionName: 'gone' },
    { label: 'Screen function', sender: 'action', actionName: 'a-screen-function' },
    { label: 'A step', sender: 'action', actionName: 'a-step' },
    { label: 'Fine', sender: 'action', actionName: 'save-shipment-event' }
  ]);
  assert.equal(r.status, 'failed');
  assert.equal(r.error.code, 'NOTIFY_PARTLY_SENT');
  var said = {};
  r.output.lines.forEach(function(l) { said[l.label] = l.ok ? 'ok' : l.code + ': ' + l.error; });
  assert.equal(said.Refuses, 'COURIER_UNKNOWN: Courier not known: undefined');
  assert.equal(said['Nothing chosen'], 'ACTION_NOT_CHOSEN: Choose the action to run.');
  assert.match(said['Not registered'], /^ACTION_NOT_FOUND: No action "gone" is registered for calls\. Actions offered: .*save-shipment-event/);
  assert.match(said['Screen function'], /^ACTION_NOT_FOUND: /);
  assert.match(said['A step'], /^ACTION_NOT_FOUND: /);
  assert.equal(said.Fine, 'ok');
  assert.equal(kept.length, 1);
});

test('an action that returns nothing: the line keeps output null', async function() {
  var r = await run([{ sender: 'action', actionName: 'refuse-unknown-courier' }], { courier: 'known' });
  assert.equal(r.status, 'success');
  assert.strictEqual(r.output.lines[0].output, null);
});
