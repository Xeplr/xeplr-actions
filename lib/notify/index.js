// SENDERS — functions registered as plugins that post a filled message
// somewhere: Slack today; a text message, a chat app, anything later. The
// `notify` step (builtins/notify.js) fills a line's design and hands it to
// the sender the line names. A sender is an ordinary action with
// `event: 'notify'`, kept in the one registry, named 'notify-<sender>':
//
//   registerSender({
//     name:   'sms',                         // what a line's `sender` says
//     label:  'Text message',                // what a person picks
//     kinds:  ['xeplr-text'],                // the designs it can post
//     designOptional: true,                  // a line may have no design (the api sender: the call as received)
//     inputSchema: [{ name: 'to', … }],      // what a line needs for it (shown by a designer)
//     send:   async ({ message, design, data, line, signal, log }) → { channel?, ts?, … }
//   })
//
// `message` is the design filled with the data — for a text design
// { text }, for a Slack design fillSlack's { text, blocks | attachments } —
// or null when the line has no design (only a `designOptional` sender).
// `line` is the line as given, with its connection already resolved by the
// host (`connectionInfoId` → `connection`). A sender throws to fail its
// line; it never needs to check "only when" or the design — the step has.

var registry = require('../registry');

var PREFIX = 'notify-';
var EVENT = 'notify';

function senderAction(name) { return PREFIX + name; }

/** Register a sender (see above). Same name again replaces it. */
function registerSender(def) {
  var d = def || {};
  if (typeof d.name !== 'string' || !/^[a-z][a-z0-9-]*$/.test(d.name)) {
    throw new Error('registerSender: `name` must be lower-case letters, digits and -, e.g. "slack"');
  }
  if (typeof d.send !== 'function') throw new Error('registerSender: sender "' + d.name + '" needs a `send` function');
  if (!Array.isArray(d.kinds) || !d.kinds.length) throw new Error('registerSender: sender "' + d.name + '" must say which designs it posts — `kinds`, e.g. ["xeplr-text"]');
  registry.register(senderOf(d));
}

/** The action a sender is kept as. Built-in senders export this shape directly. */
function senderOf(d) {
  return {
    name: senderAction(d.name),
    event: EVENT,
    description: (d.label || d.name) + ' — posts ' + d.kinds.join(', ') + ' designs.' + (d.description ? ' ' + d.description : ''),
    inputSchema: Array.isArray(d.inputSchema) ? d.inputSchema : [],
    example: { sender: d.name, label: d.label || d.name, kinds: d.kinds.slice(), designOptional: Boolean(d.designOptional) },
    execute: d.send
  };
}

/** The senders registered: [{ name, label, kinds, designOptional, inputSchema }] — for a line's "Send with" dropdown. */
function senders() {
  return registry.list().filter(function(a) { return a.event === EVENT && a.name.indexOf(PREFIX) === 0; }).map(function(a) {
    var ex = a.example || {};
    return { name: a.name.slice(PREFIX.length), label: ex.label || a.name.slice(PREFIX.length), kinds: ex.kinds || [], designOptional: Boolean(ex.designOptional), inputSchema: a.inputSchema };
  });
}

/** A registered sender's definition, or null. */
function senderNamed(name) {
  if (typeof name !== 'string' || !name) return null;
  var def = registry.get(senderAction(name));
  return def && def.event === EVENT ? def : null;
}

// The message model: @xeplr/ui-factory's, the designers' own code (ESM).
var modelReady = null;
function messageModel(who) {
  if (!modelReady) {
    modelReady = import('@xeplr/ui-factory/model').then(function(m) {
      if (typeof m.fillText !== 'function') throw new Error('it is older than 1.29 (no text designs)');
      return m;
    }).catch(function(err) {
      modelReady = null;
      throw new Error((who || 'notify') + ": '@xeplr/ui-factory' (1.29 or later) is needed for the message designs — npm install @xeplr/ui-factory. (" + err.message + ')');
    });
  }
  return modelReady;
}

/** A design filled with data, by its kind → the message a sender posts. Throws for a kind no designer makes. */
function fill(m, design, data) {
  var kind = design && design.kind;
  if (kind === m.TEXT_KIND) return { text: m.fillText(design, data).text };
  if (kind === m.SLACK_KIND) {
    var s = m.fillSlack(design, data);
    delete s.problems;
    return s;
  }
  var err = new Error('The message is not a design made in the designers (' + (kind ? '"' + kind + '"' : 'no kind') + ').');
  err.code = 'NOTIFY_INVALID';
  throw err;
}

// ACTIONS FOR CALLS — an app's own actions that take a whole call and decide
// what to do with it (the `action` sender runs them). Registered with
// `event: 'call'`; called as execute({ data, line, signal, log }).
var CALL_EVENT = 'call';

/** The actions written for calls: [{ name, label, description }] — a "Run an action" line's dropdown. */
function callActions() {
  return registry.list().filter(function(a) { return a.event === CALL_EVENT; }).map(function(a) {
    return { name: a.name, label: a.label || a.name, description: a.description || '' };
  });
}

/** An action written for calls, by name, or null. */
function callActionNamed(name) {
  if (typeof name !== 'string' || !name) return null;
  var def = registry.get(name);
  return def && def.event === CALL_EVENT ? def : null;
}

module.exports = { callActions: callActions, callActionNamed: callActionNamed, CALL_EVENT: CALL_EVENT, registerSender: registerSender, senderOf: senderOf, senders: senders, senderNamed: senderNamed, messageModel: messageModel, fill: fill, SENDER_PREFIX: PREFIX, SENDER_EVENT: EVENT };
