// The `email` sender of the notify step: a text design, filled with the
// call's data, sent as an email through this install's own mail service
// (@xeplr/utils, the SMTP_* settings every app already has for its sign-in
// mails) — the same path email-send takes when "Provide my own connection" is
// off. No mailbox is configured per line.
//
//   to       one or more addresses, separated by commas or semicolons; each
//            may be a {{value}} from the call ({{customer.email}})
//   subject  words with {{values}}, filled like the design
//
// The body is the design's words: sent as plain text and as HTML (escaped,
// line breaks kept), so a value can never become markup or a link.

var notify = require('../notify');
var emailDrivers = require('../drivers/email');

var MAX_TO = 50;
var ADDRESS = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/;

function refuse(message, code) {
  var err = new Error(message);
  err.code = code || 'EMAIL_INVALID';
  return err;
}

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** The words as HTML: escaped; a blank line starts a paragraph, a line break stays one. */
function htmlOf(text) {
  return String(text || '').split(/\n{2,}/).map(function(p) {
    return '<p style="margin:0 0 12px">' + escapeHtml(p).replace(/\n/g, '<br>') + '</p>';
  }).join('');
}

/** Words with {{values}} filled from the data, by the text designer's own code. */
function filled(m, words, data, what) {
  if (!String(words || '').trim()) return '';
  return m.fillText({ kind: m.TEXT_KIND, version: 1, id: what, name: what, text: String(words) }, data).text;
}

/** The addresses, filled and checked: a wrong one is named, never dropped. */
function recipients(m, to, data) {
  var list = filled(m, Array.isArray(to) ? to.join(',') : to, data, 'to')
    .split(/[,;\n]+/).map(function(a) { return a.trim(); }).filter(Boolean);
  if (!list.length) throw refuse('Who it goes to is empty' + (String(to || '').indexOf('{{') !== -1 ? ' (the value in "Send to" was blank in this call)' : '') + '.', 'EMAIL_NO_RECIPIENT');
  var wrong = list.filter(function(a) { return !ADDRESS.test(a); });
  if (wrong.length) throw refuse('Not an email address: ' + wrong.join(', ') + '.', 'EMAIL_BAD_ADDRESS');
  if (list.length > MAX_TO) throw refuse('At most ' + MAX_TO + ' addresses in one line.', 'EMAIL_TOO_MANY');
  return list.filter(function(a, i) { return list.indexOf(a) === i; });
}

module.exports = notify.senderOf({
  name: 'email',
  label: 'Email',
  kinds: ['xeplr-text'],
  description: 'Sends the words as an email, through this app\'s own mail service.',
  inputSchema: [
    { name: 'to', type: 'string', order: 1, required: true,
      description: 'Who it goes to: addresses separated by commas; a {{value}} from the call works too, e.g. {{customer.email}}.' },
    { name: 'subject', type: 'string', order: 2, required: true,
      description: 'The subject, with {{values}} from the call, e.g. Order {{order_id}} is {{status}}.' }
  ],
  send: async function(ctx) {
    var line = ctx.line || {};
    var data = ctx.values || ctx.data || {};
    var m = await notify.messageModel('notify (email)');
    var to = recipients(m, line.to, data);
    var subject = filled(m, line.subject, data, 'subject').replace(/[\r\n]+/g, ' ').trim();
    if (!subject) throw refuse('The subject is empty' + (String(line.subject || '').indexOf('{{') !== -1 ? ' (its values were blank in this call)' : '') + '.', 'EMAIL_NO_SUBJECT');
    var text = (ctx.message && ctx.message.text) || '';
    var provider = emailDrivers.getOutboundProvider();
    provider.checkRequires('notify (email)', { useSystem: true });
    var sent = await provider.send(null, { to: to, subject: subject, html: htmlOf(text), text: text }, true);
    return { channel: to.join(', '), via: sent && sent.via };
  }
});

module.exports._htmlOf = htmlOf;
