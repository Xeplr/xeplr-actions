// POSTING TO SLACK — one copy, for the slack-send step and the notify step's
// `slack` sender. A resolved Slack connection (@xeplr/connections, type
// 'slack') posts one of two ways, as the connection says:
//
//   a bot       into `channel` (an id like C0123, or a name); Slack answers
//               with the message's id (ts)
//   a webhook   into the one channel its address was made for; `channel` is
//               not used and no id comes back
//
// The client is @xeplr/utils' slack (2.3+), lazy: checked when used.

function refuse(message, code) {
  var err = new Error(message);
  err.code = code || 'SLACK_SEND_INVALID';
  return err;
}

function slackClient(who) {
  var utils;
  try {
    utils = require('@xeplr/utils');
  } catch (_) {
    throw new Error(who + ": '@xeplr/utils' (2.3 or later) is needed to post to Slack — npm install @xeplr/utils.");
  }
  if (!utils.slack || typeof utils.slack.webhook !== 'function') {
    throw new Error(who + ": '@xeplr/utils' is older than 2.3 — it cannot post to Slack through a webhook. Update it.");
  }
  return utils.slack;
}

/** Posts one message ({ text, blocks?, attachments? }) through a resolved connection → { channel, ts, postsWith }. */
async function post(slack, connection, channel, message, signal) {
  var c = connection || {};
  var postsWith = c.postsWith || (c.webhookUrl ? 'webhook' : 'bot');
  if (postsWith === 'webhook') {
    if (!c.webhookUrl) throw refuse('The Slack connection has no webhook address.', 'CONNECTION_NOT_FOUND');
    var r = await slack.webhook({ url: c.webhookUrl, origin: c.origin }).post(message, { signal: signal });
    return { channel: r.channel, ts: r.ts, postsWith: 'webhook' };
  }
  if (!c.token) throw refuse('Choose the Slack connection to post with.', 'CONNECTION_NOT_FOUND');
  var to = String(channel || '').replace(/^#/, '').trim();
  if (!to) throw refuse('Choose the channel to post in.', 'CHANNEL_MISSING');
  var posted = await slack.create({ token: c.token, endpoint: c.endpoint }).post(Object.assign({}, message, { channel: to }), { signal: signal });
  return { channel: posted.channel, ts: posted.ts, postsWith: 'bot' };
}

/** Plain words as Slack text: &, < and > escaped, so a value "<!channel>" pings nobody. */
function escapeText(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

module.exports = { refuse: refuse, slackClient: slackClient, post: post, escapeText: escapeText };
