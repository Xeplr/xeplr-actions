// slack-send action — a designed Slack message, filled with data, posted.
//
// THE MESSAGE COMES WHOLE. `message` is the design itself — the document
// @xeplr/ui-factory's Slack designer makes (kind 'xeplr-slack': blocks with
// {{fields}}, formats, a block repeated per list item). Nothing is looked up
// by id: whoever runs the step hands over the message to send. It is filled
// with `data` by ui-factory's own fillSlack — the code the designer previews
// with — so what was previewed is what Slack gets.
//
// WHERE IT GOES is a saved Slack connection (@xeplr/connections, type
// 'slack'), resolved by the host from `slackConnectionInfoId` like every
// other step's connection — the step never holds the token. It posts one of
// two ways, as the connection says:
//
//   a bot       into `channel` (an id like C0123, or a name); Slack answers
//               with the message's id (ts)
//   a webhook   into the one channel its address was made for; `channel` is
//               not used and no id comes back
//
// ONLY WHEN: `when` is a list of rules ({ field, op, value }, all must hold)
// checked against `data` first; when they do not hold, nothing is posted and
// the step says it was skipped. ui-factory's slackWhen, the designer's own.
//
// SEVERAL AT ONCE: `lines` — each { message, slackConnectionInfoId, channel,
// when, label } — sends each line its own way, with the same `data`. That is
// one step for "this call goes to #shipping when Delivered, to #ops when RTO",
// where the number of lines is the user's, not the workflow's. Each line's
// connection is resolved by the host too (connections.js resolves ids inside
// a list of items). A line that fails does not stop the others; the step
// fails when any did, naming each.
//
// Peers: @xeplr/ui-factory (the Slack model) and @xeplr/utils (the Slack
// client), both lazy, checked at run.

var MAX_LINES = 50;
var SEND_TIME_MS = 60000;

var modelReady = null;
function slackModel() {
  if (!modelReady) {
    modelReady = import('@xeplr/ui-factory/model').catch(function(err) {
      modelReady = null;
      throw new Error("slack-send: '@xeplr/ui-factory' (1.28 or later) is needed for the Slack message model — npm install @xeplr/ui-factory. (" + err.message + ')');
    });
  }
  return modelReady;
}

function slackClient() {
  var utils;
  try {
    utils = require('@xeplr/utils');
  } catch (_) {
    throw new Error("slack-send: '@xeplr/utils' (2.3 or later) is needed to post to Slack — npm install @xeplr/utils.");
  }
  if (!utils.slack || typeof utils.slack.webhook !== 'function') {
    throw new Error("slack-send: '@xeplr/utils' is older than 2.3 — it cannot post to Slack through a webhook. Update it.");
  }
  return utils.slack;
}

function refuse(message, code) {
  var err = new Error(message);
  err.code = code || 'SLACK_SEND_INVALID';
  return err;
}

/** A checked design document, or a refusal saying what is wrong with it. */
function designOf(m, message, where) {
  if (!message || typeof message !== 'object' || Array.isArray(message) || message.kind !== m.SLACK_KIND) {
    throw refuse(where + 'the message is not a Slack message design (made in the Slack designer).');
  }
  var v = m.validateSlack(message);
  if (!v.ok) throw refuse(where + v.errors[0].message);
  return message;
}

/** Posts one filled message through a resolved connection → { channel, ts, postsWith }. */
async function post(slack, connection, channel, filled, signal) {
  var c = connection || {};
  var postsWith = c.postsWith || (c.webhookUrl ? 'webhook' : 'bot');
  if (postsWith === 'webhook') {
    if (!c.webhookUrl) throw refuse('The Slack connection has no webhook address.', 'CONNECTION_NOT_FOUND');
    var r = await slack.webhook({ url: c.webhookUrl, origin: c.origin }).post(filled, { signal: signal });
    return { channel: r.channel, ts: r.ts, postsWith: 'webhook' };
  }
  if (!c.token) throw refuse('Choose the Slack connection to post with.', 'CONNECTION_NOT_FOUND');
  var to = String(channel || '').replace(/^#/, '').trim();
  if (!to) throw refuse('Choose the channel to post in.', 'CHANNEL_MISSING');
  var posted = await slack.create({ token: c.token, endpoint: c.endpoint }).post(Object.assign({}, filled, { channel: to }), { signal: signal });
  return { channel: posted.channel, ts: posted.ts, postsWith: 'bot' };
}

/** One line: skipped, sent, or why not. Never throws. */
async function sendLine(m, slack, line, data, signal, index) {
  var out = { line: index + 1, label: line.label || null, channel: line.channel || null };
  try {
    var rules = Array.isArray(line.when) ? line.when.filter(function(r) { return r && r.field; }) : [];
    if (rules.length && !m.slackWhen(rules, data)) {
      out.ok = true;
      out.skipped = true;
      return out;
    }
    var design = designOf(m, line.message, '');
    out.design = design.name || null;
    var filled = m.fillSlack(design, data);
    var sent = await post(slack, line.slackConnection, line.channel, filled, signal);
    out.ok = true;
    out.channel = sent.channel || out.channel;
    out.ts = sent.ts;
    out.postsWith = sent.postsWith;
  } catch (err) {
    if (signal && signal.aborted) throw err;
    out.ok = false;
    out.error = err.message;
    if (err.code) out.code = err.code;
  }
  return out;
}

module.exports = {
  name: 'slack-send',
  // It posts, so it is never previewed.
  example: { sent: 1, skipped: 1, failed: 0, lines: [{ line: 1, ok: true, channel: 'C0123', ts: '1765440000.000100', postsWith: 'bot' }, { line: 2, ok: true, skipped: true }] },
  description: 'Post a Slack message designed in the Slack designer, filled with data — through a saved Slack connection (a bot into the channel chosen, or a webhook into its channel). Only when: post only when the data meets the rules. Several lines: each its own message, channel and rules.',
  requires: [],   // @xeplr/ui-factory and @xeplr/utils checked at run

  inputSchema: [
    { name: 'slackConnectionInfoId', type: 'string', order: 1,
      description: 'The saved Slack connection to post with (Settings → Connections): a bot, or a webhook.' },
    { name: 'slackConnection', type: 'object', system: true,
      description: 'Filled by the host from slackConnectionInfoId — never typed.' },
    { name: 'channel', type: 'string', order: 2,
      description: 'The channel, for a bot: its id (C0123) or name. A webhook posts to its own channel and ignores this.' },
    { name: 'message', type: 'object', order: 3,
      description: 'The message: a design from the Slack designer, with {{fields}} filled from data.' },
    { name: 'data', type: 'object', order: 4,
      description: 'What fills the message\'s {{fields}} and what the only-when rules look at, e.g. {trigger.body}.' },
    { name: 'when', type: 'array', order: 5, group: 'Only when',
      description: 'Post only when every rule holds: [{ field: "status", op: "eq", value: "Delivered" }]. Ops: eq, neq, contains, notContains, startsWith, gt, lt, notEmpty, isEmpty.' },
    { name: 'lines', type: 'array', order: 6, group: 'Several messages',
      description: 'Instead of the fields above: several messages, each { message, slackConnectionInfoId, channel, when, label }, each sent its own way with the same data.' }
  ],

  execute: async function(ctx) {
    var input = ctx.input || {};
    var system = ctx.system || {};
    var signal = system.signal ? AbortSignal.any([system.signal, AbortSignal.timeout(SEND_TIME_MS)]) : AbortSignal.timeout(SEND_TIME_MS);
    var data = input.data && typeof input.data === 'object' && !Array.isArray(input.data) ? input.data : {};

    var lines;
    if (Array.isArray(input.lines) && input.lines.length) {
      if (input.message) throw refuse('Give either one message or lines, not both.');
      if (input.lines.length > MAX_LINES) throw refuse('At most ' + MAX_LINES + ' lines in one step.');
      lines = input.lines.map(function(l) { return l && typeof l === 'object' ? l : {}; });
    } else {
      if (!input.message) throw refuse('Which message? Design one in the Slack designer.');
      lines = [{ message: input.message, slackConnection: input.slackConnection, channel: input.channel, when: input.when }];
    }

    var m = await slackModel();
    var slack = slackClient();
    var results = [];
    for (var i = 0; i < lines.length; i++) {
      var r = await sendLine(m, slack, lines[i], data, signal, i);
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
      err.code = out.sent ? 'SLACK_PARTLY_SENT' : 'SLACK_NOT_SENT';
      err.output = out;
      throw err;
    }
    return out;
  }
};
