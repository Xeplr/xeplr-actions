// The `slack` sender of the notify step: posts a filled design through a
// saved Slack connection — a bot into the line's `channel`, or a webhook
// into its own channel (notify/slackPost.js, the code slack-send posts with).
//
//   a text design   its words, with &, < and > escaped: a value "<!channel>"
//                   pings nobody
//   a Slack design  fillSlack's Block Kit, as slack-send posts it

var notify = require('../notify');
var shared = require('../notify/slackPost');

module.exports = notify.senderOf({
  name: 'slack',
  label: 'Slack',
  kinds: ['xeplr-text', 'xeplr-slack'],
  description: 'A bot posts into the channel chosen; a webhook into its own channel.',
  inputSchema: [
    { name: 'connectionInfoId', type: 'string', order: 1, description: 'The saved Slack connection to post with (Settings → Connections): a bot, or a webhook.' },
    { name: 'channel', type: 'string', order: 2, description: 'For a bot: the channel\'s id (C0123) or name. A webhook posts to its own channel.' }
  ],
  send: async function(ctx) {
    var line = ctx.line || {};
    var message = ctx.design && ctx.design.kind === 'xeplr-text' ? { text: shared.escapeText(ctx.message.text) } : ctx.message;
    var sent = await shared.post(shared.slackClient('notify (slack)'), line.connection, line.channel, message, ctx.signal);
    return { channel: sent.channel, ts: sent.ts, postsWith: sent.postsWith };
  }
});
