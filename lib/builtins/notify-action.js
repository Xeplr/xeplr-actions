// The `action` sender of the notify step: hands the WHOLE call to an action
// the app registered for calls, and that action decides what to do with it —
// which database, which table, add or update, anything. The line says only
// which action.
//
// An action written for calls (the app's own code):
//
//   register({
//     name: 'save-shipment-event',
//     label: 'Save shipment updates',          // what a person picks
//     event: 'call',                           // offered to "Run an action" lines
//     description: 'Keeps each courier update in the shipments table.',
//     execute: async function({ data, line, signal, log }) {
//       // data = the call, exactly as it came
//       return { saved: 1 };                   // kept on the line as `output`
//     }
//   })
//
// An action that throws fails its line (the notify step then names it); the
// other lines still run. `signal` is the run's stop switch: pass it on to
// every query, so a stopped run stops in the database too.

var notify = require('../notify');

function refuse(message, code) {
  var err = new Error(message);
  err.code = code || 'ACTION_INVALID';
  return err;
}

module.exports = notify.senderOf({
  name: 'action',
  label: 'Run an action',
  kinds: ['xeplr-text'],
  designOptional: true,
  description: 'Hands the whole call to an action written for calls; the action decides what to do with it.',
  inputSchema: [
    { name: 'actionName', type: 'string', order: 1, required: true, optionsFrom: 'callActions',
      description: 'The action to run with the call (one this app registered for calls).' }
  ],
  send: async function(ctx) {
    var line = ctx.line || {};
    var name = String(line.actionName || '').trim();
    if (!name) throw refuse('Choose the action to run.', 'ACTION_NOT_CHOSEN');
    var def = notify.callActionNamed(name);
    if (!def) throw refuse('No action "' + name + '" is registered for calls. Actions offered: ' + (notify.callActions().map(function(a) { return a.name; }).join(', ') || 'none') + '.', 'ACTION_NOT_FOUND');
    var output = await def.execute({ data: ctx.data, mt: ctx.mt || {}, line: line, signal: ctx.signal, log: ctx.log || function() {} });
    return { channel: def.label || name, output: output === undefined ? null : output };
  }
});
