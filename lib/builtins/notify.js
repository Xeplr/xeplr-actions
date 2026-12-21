// notify action — a message designed once, filled with data, posted by the
// senders the lines name.
//
// Each LINE says what to post and how:
//
//   { label, design, sender, when, connectionInfoId?, channel?, … }
//
//   design   the design itself (@xeplr/ui-factory's document: a text design
//            'xeplr-text', or a Slack design 'xeplr-slack') — handed over
//            whole, never looked up here. Left out only for a sender that
//            allows it (`designOptional`: api, sending the call as received)
//   sender   which registered sender posts it — 'slack', 'email', 'api' —
//            notify/index.js registerSender, a function registered as a plugin
//   when     rules ({ field, op, value }, all must hold) checked against
//            `data` first; when they do not hold the line is skipped
//   the rest is the sender's own (its inputSchema): for slack, the saved
//            connection (`connectionInfoId`, resolved by the host into
//            `connection`, never stored) and the `channel`; for email `to`
//            and `subject`; for api the API connection, `method`, `path`, `send`
//
// The ids the call's ADDRESS carried (`mt`: mtId1–mtId4, a hook's
// {trigger.mt}) sit beside the call's own values as `mtId1`…`mtId4`: in a
// design ({{mtId1}}), an only-when rule, a database column, an API path. The
// address wins over a field of the same name in the call. Senders get them in
// `values` (the call + the ids) and `mt`; `data` stays the call as received
// (what the api sender posts on).
//
// The design is filled by ui-factory's own code (fillText / fillSlack, what
// the designers preview with), so what was previewed is what is posted. A
// line that fails does not stop the others; the step fails when any did,
// naming each (NOTIFY_PARTLY_SENT / NOTIFY_NOT_SENT, output kept).

var notify = require('../notify');

var MAX_LINES = 50;
var MT_KEYS = ['mtId1', 'mtId2', 'mtId3', 'mtId4'];

/** The address's ids, tidied: { mtIdN: text } — only mtId1–mtId4 with a value. */
function addressIds(mt) {
  var out = {};
  if (!mt || typeof mt !== 'object' || Array.isArray(mt)) return out;
  MT_KEYS.forEach(function(k) {
    var v = mt[k];
    if (v === undefined || v === null || v === '' || typeof v === 'object') return;
    out[k] = String(v);
  });
  return out;
}

/** The call's values with the address's ids beside them (the address wins). */
function valuesOf(data, ids) {
  return Object.keys(ids).length ? Object.assign({}, data, ids) : data;
}
var SEND_TIME_MS = 60000;

function refuse(message, code) {
  var err = new Error(message);
  err.code = code || 'NOTIFY_INVALID';
  return err;
}

/** One line: skipped, sent, or why not. Never throws, unless stopped. */
async function sendLine(m, line, data, ids, system, signal, index, namedIds) {
  var values = valuesOf(data, ids);
  var out = { line: index + 1, label: line.label || null, sender: line.sender || null, channel: line.channel || null };
  try {
    var rules = Array.isArray(line.when) ? line.when.filter(function(r) { return r && r.field; }) : [];
    if (rules.length && !m.slackWhen(rules, values)) {
      out.ok = true;
      out.skipped = true;
      return out;
    }
    var sender = notify.senderNamed(line.sender);
    if (!sender) throw refuse(line.sender ? 'No sender "' + line.sender + '" is registered.' : 'Choose who sends it (the sender).', 'SENDER_NOT_FOUND');
    var design = line.design;
    var hasDesign = Boolean(design) && typeof design === 'object' && !Array.isArray(design);
    var ex = sender.example || {};
    var message = null;
    if (hasDesign) {
      var kinds = ex.kinds || [];
      if (kinds.indexOf(design.kind) === -1) throw refuse('The "' + line.sender + '" sender cannot post a ' + (design.kind || 'design of no kind') + ' design.');
      out.design = design.name || null;
      message = notify.fill(m, design, values);
    } else if (!ex.designOptional) {
      throw refuse('Choose the message to send (a design).');
    }
    var sent = await sender.execute({ message: message, design: design, data: data, values: values, mt: ids, namedIds: namedIds, line: line, signal: signal, log: system.log });
    out.ok = true;
    if (sent && typeof sent === 'object') {
      if (sent.channel) out.channel = sent.channel;
      if (sent.ts) out.ts = sent.ts;
      if (sent.postsWith) out.postsWith = sent.postsWith;
      if (sent.status) out.status = sent.status;
      if (Array.isArray(sent.messages)) out.messages = sent.messages;
      if (Object.prototype.hasOwnProperty.call(sent, 'output')) out.output = sent.output;
    }
  } catch (err) {
    if (signal && signal.aborted) throw err;
    out.ok = false;
    out.error = err.message;
    if (err.code) out.code = err.code;
  }
  return out;
}

module.exports = {
  name: 'notify',
  _valuesOf: valuesOf,
  _addressIds: addressIds,
  // It posts, so it is never previewed.
  example: { sent: 1, skipped: 1, failed: 0, lines: [{ line: 1, ok: true, sender: 'slack', channel: 'C0123', ts: '1765440000.000100' }, { line: 2, ok: true, skipped: true }] },
  description: 'Send a designed message, filled with data, by the senders the lines name (Slack, email, another system\'s API). Each line: a design, a sender and where, and "only when" rules. A line that fails does not stop the others.',
  requires: [],   // @xeplr/ui-factory checked at run; each sender checks its own

  inputSchema: [
    { name: 'data', type: 'object', order: 1,
      description: 'What fills the designs\' {{values}} and what the only-when rules look at, e.g. {trigger.body}.' },
    { name: 'lines', type: 'array', order: 2,
      description: 'Each { label, design, sender, when, …the sender\'s own }: the design (made in a designer), who sends it, where, and only when. Several lines: one call, several actions.' },
    { name: 'mt', type: 'object', order: 3,
      description: 'The ids the call\'s address carried, { mtId1, …, mtId4 } (a hook\'s {trigger.mt}): read beside the call\'s values as mtId1…mtId4.' }
  ],

  execute: async function(ctx) {
    var input = ctx.input || {};
    var system = ctx.system || {};
    var signal = system.signal ? AbortSignal.any([system.signal, AbortSignal.timeout(SEND_TIME_MS)]) : AbortSignal.timeout(SEND_TIME_MS);
    var data = input.data && typeof input.data === 'object' && !Array.isArray(input.data) ? input.data : {};
    if (!Array.isArray(input.lines) || !input.lines.length) throw refuse('Add a line: what to send, who sends it, and where.');
    if (input.lines.length > MAX_LINES) throw refuse('At most ' + MAX_LINES + ' lines in one step.');
    var lines = input.lines.map(function(l) { return l && typeof l === 'object' ? l : {}; });

    var ids = addressIds(input.mt);
    var m = await notify.messageModel('notify');
    var results = [];
    // Named new ids ({{$newId.customer}}): made once per call, the same in
    // every line of it — one action's new row and another's link to it.
    var namedIds = {};
    for (var i = 0; i < lines.length; i++) {
      var r = await sendLine(m, lines[i], data, ids, system, signal, i, namedIds);
      results.push(r);
      if (typeof system.log === 'function') {
        system.log(r.skipped ? 'Line ' + r.line + ': skipped (only when)' : r.ok ? 'Line ' + r.line + ': sent' + (r.channel ? ' to ' + r.channel : '') : 'Line ' + r.line + ': ' + r.error);
      }
    }

    var out = {
      sent: results.filter(function(r) { return r.ok && !r.skipped; }).length,
      skipped: results.filter(function(r) { return r.skipped; }).length,
      failed: results.filter(function(r) { return !r.ok; }).length,
      lines: results
    };
    if (out.failed) {
      var err = new Error(results.filter(function(r) { return !r.ok; }).map(function(r) {
        return (lines.length > 1 ? 'Line ' + r.line + (r.label ? ' (' + r.label + ')' : '') + ': ' : '') + r.error;
      }).join('; '));
      err.code = out.sent ? 'NOTIFY_PARTLY_SENT' : 'NOTIFY_NOT_SENT';
      err.output = out;
      throw err;
    }
    return out;
  }
};
