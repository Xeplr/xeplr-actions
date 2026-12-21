// The `whatsapp` sender of the notify step: a WhatsApp message through Meta's
// WhatsApp Cloud API, from the business number of a saved WhatsApp
// connection, by the one API-call code every step uses (lib/apiCall.js).
//
// THE CONNECTION (resolved by the host from `connectionInfoId`):
//   baseUrl        https://graph.facebook.com/v<version>  (the version lives
//                  in the connection type, not here)
//   auth           { type: 'bearer', token: '<a system user token with
//                  whatsapp_business_messaging>' }
//   phoneNumberId  the sending number's id in WhatsApp Manager (not the
//                  number itself)
//
// A LINE:
//   to        phone numbers with the country code, separated by commas; a
//             {{value}} from the call works: {{customer.phone}}. "+91 98765-43210"
//             and "0091…" are both 919876543210. Each number once, at most 50.
//   sendAs    template (default) — a template approved in WhatsApp Manager:
//               templateName, templateLanguage (en, en_US, hi …) and
//               templateValues, the words for its {{1}}, {{2}} … in order,
//               each may hold {{values}} from the call. No design needed.
//             text — the design's words. WhatsApp delivers these only within
//               24 hours of the person's last message to the business; outside
//               that Meta refuses (WHATSAPP_WINDOW_CLOSED): send a template.
//
// One call per number (the API takes one). Never tried again: a call that
// timed out may still have been delivered, and a second try would send the
// message twice. A failure after some numbers were sent names those numbers.

var notify = require('../notify');
var apiCall = require('../apiCall');

var SEND_AS = ['template', 'text'];
var MAX_TO = 50;
var TIME_MS = 30000;

function refuse(message, code, extra) {
  var err = new Error(message);
  err.code = code || 'WHATSAPP_INVALID';
  Object.assign(err, extra || {});
  return err;
}

/** Words with {{values}} filled from the data, by the text designer's own code. */
function filled(m, words, data, what) {
  if (!String(words == null ? '' : words).trim()) return '';
  return m.fillText({ kind: m.TEXT_KIND, version: 1, id: what, name: what, text: String(words) }, data).text;
}

/** A phone number as WhatsApp wants it: digits only, country code first. Null when it is not one. */
function numberOf(raw) {
  var s = String(raw || '').replace(/[\s().-]/g, '');
  if (s.indexOf('+') === 0) s = s.slice(1);
  else if (s.indexOf('00') === 0) s = s.slice(2);
  return /^[1-9]\d{7,14}$/.test(s) ? s : null;
}

/** The numbers, filled and checked: a wrong one is named, never dropped. */
function recipients(m, to, data) {
  var list = filled(m, Array.isArray(to) ? to.join(',') : to, data, 'to')
    .split(/[,;\n]+/).map(function(a) { return a.trim(); }).filter(Boolean);
  if (!list.length) {
    throw refuse('Who it goes to is empty' + (String(to || '').indexOf('{{') !== -1 ? ' (the value in "Send to" was blank in this call)' : '') + '.', 'WHATSAPP_NO_RECIPIENT');
  }
  var wrong = list.filter(function(a) { return !numberOf(a); });
  if (wrong.length) {
    throw refuse('Not a phone number with its country code: ' + wrong.join(', ') + '. Write it as 919876543210 or +91 98765 43210.', 'WHATSAPP_BAD_NUMBER');
  }
  var numbers = list.map(numberOf).filter(function(n, i, all) { return all.indexOf(n) === i; });
  if (numbers.length > MAX_TO) throw refuse('At most ' + MAX_TO + ' numbers in one line.', 'WHATSAPP_TOO_MANY');
  return numbers;
}

/** What goes to Meta for one number, without the number. */
function messageOf(m, line, ctx) {
  var sendAs = String(line.sendAs || 'template');
  if (SEND_AS.indexOf(sendAs) === -1) throw refuse('"' + line.sendAs + '" is not a way to send. Ways: ' + SEND_AS.join(', ') + '.', 'WHATSAPP_SEND_AS_INVALID');
  if (sendAs === 'text') {
    var text = ctx.message && ctx.message.text;
    if (!ctx.message) throw refuse('Choose the message (a design) to send its words.', 'WHATSAPP_NO_MESSAGE');
    if (!String(text || '').trim()) throw refuse('The message is empty (its values were blank in this call).', 'WHATSAPP_NO_MESSAGE');
    return { type: 'text', text: { body: text, preview_url: false } };
  }
  var name = String(line.templateName || '').trim();
  if (!name) throw refuse('Choose the template to send (its name in WhatsApp Manager → Message templates).', 'WHATSAPP_NO_TEMPLATE');
  if (!/^[a-z0-9_]+$/.test(name)) throw refuse('"' + name + '" is not a template name: those are lower-case letters, digits and _, e.g. order_update.', 'WHATSAPP_NO_TEMPLATE');
  var language = String(line.templateLanguage || 'en').trim();
  var values = (Array.isArray(line.templateValues) ? line.templateValues : []).map(function(v, i) {
    var one = filled(m, v, ctx.values || ctx.data || {}, 'value' + (i + 1)).trim();
    if (!one) throw refuse('Value ' + (i + 1) + ' of the template is empty' + (String(v || '').indexOf('{{') !== -1 ? ' (it was blank in this call)' : '') + ': WhatsApp refuses an empty value.', 'WHATSAPP_EMPTY_VALUE');
    return { type: 'text', text: one };
  });
  var template = { name: name, language: { code: language } };
  if (values.length) template.components = [{ type: 'body', parameters: values }];
  return { type: 'template', template: template };
}

/** Meta's own reason, in words a person can act on. */
function refusal(status, answer) {
  var e = answer && typeof answer === 'object' && answer.error;
  if (!e) {
    var said = typeof answer === 'string' ? answer : JSON.stringify(answer || '');
    return refuse('WhatsApp answered ' + status + (said ? ': ' + said.slice(0, 300) : '') + '.', 'HTTP_' + status);
  }
  var why = (e.error_data && e.error_data.details) || e.error_user_msg || e.message || 'refused';
  var code = Number(e.code);
  var extra = { metaCode: code };
  if (code === 190) return refuse('Meta refused the token: ' + why + ' Make a new one for the system user and save it in the connection.', 'WHATSAPP_TOKEN', extra);
  if (code === 10 || code === 200) return refuse('Meta refused: ' + why + ' The token needs whatsapp_business_messaging on this WhatsApp account.', 'WHATSAPP_PERMISSION', extra);
  if (code === 131047) return refuse('More than 24 hours have passed since this person last wrote to you, so WhatsApp takes only a template now: send as template.', 'WHATSAPP_WINDOW_CLOSED', extra);
  if (code === 132000 || code === 132001 || code === 132012) return refuse('The template was refused: ' + why + ' Check its name, language and how many values it takes in WhatsApp Manager.', 'WHATSAPP_TEMPLATE', extra);
  if (code === 131026) return refuse('WhatsApp could not deliver it: ' + why + ' The number may not be on WhatsApp.', 'WHATSAPP_UNDELIVERABLE', extra);
  if (code === 4 || code === 80007 || code === 130429 || code === 131056) return refuse('WhatsApp says slow down: ' + why, 'WHATSAPP_SLOW_DOWN', extra);
  return refuse('WhatsApp refused: ' + why, 'WHATSAPP_REFUSED', extra);
}

module.exports = notify.senderOf({
  name: 'whatsapp',
  label: 'WhatsApp',
  kinds: ['xeplr-text'],
  designOptional: true,
  description: 'Sends a WhatsApp message from your business number: an approved template, or a design\'s words within 24 hours of the person writing to you.',
  inputSchema: [
    { name: 'connectionInfoId', type: 'string', order: 1, required: true,
      description: 'The saved WhatsApp connection to send from (Settings → Connections).' },
    { name: 'to', type: 'string', order: 2, required: true,
      description: 'Phone numbers with the country code, separated by commas; a {{value}} from the call works too, e.g. {{customer.phone}}.' },
    { name: 'sendAs', type: 'string', order: 3, default: 'template', options: SEND_AS,
      description: 'template: one approved in WhatsApp Manager (always delivered). text: the design\'s words, delivered only within 24 hours of the person writing to you.' },
    { name: 'templateName', type: 'string', order: 4,
      description: 'The template\'s name in WhatsApp Manager → Message templates, e.g. order_update.' },
    { name: 'templateLanguage', type: 'string', order: 5, default: 'en',
      description: 'The template\'s language code, as in WhatsApp Manager: en, en_US, hi …' },
    { name: 'templateValues', type: 'array', order: 6,
      description: 'The words for the template\'s {{1}}, {{2}} … in order; each may hold {{values}} from the call, e.g. {{order_id}}.' }
  ],
  send: async function(ctx) {
    var line = ctx.line || {};
    var conn = line.connection;
    if (!conn || typeof conn !== 'object') throw refuse('Choose the WhatsApp connection to send from.', 'WHATSAPP_NO_CONNECTION');
    var phoneNumberId = String(conn.phoneNumberId || '').trim();
    if (!/^\d+$/.test(phoneNumberId)) throw refuse('The connection has no phone number id: it is not a WhatsApp connection, or it was saved without one.', 'WHATSAPP_NO_CONNECTION');
    var m = await notify.messageModel('notify (whatsapp)');
    var numbers = recipients(m, line.to, ctx.values || ctx.data || {});
    var message = messageOf(m, line, ctx);
    var sent = [];
    for (var i = 0; i < numbers.length; i++) {
      var body = Object.assign({ messaging_product: 'whatsapp', recipient_type: 'individual', to: numbers[i] }, message);
      var r, answer;
      try {
        r = await apiCall.send(conn, { method: 'POST', path: '/' + phoneNumberId + '/messages', body: body, bodyType: 'json' },
          { timeoutMs: TIME_MS, retries: 0, signal: ctx.signal });
        answer = await apiCall.readBody(r.res);
      } catch (err) {
        if (sent.length) err.message += ' Already sent to ' + sent.map(function(s) { return s.to; }).join(', ') + '.';
        throw err;
      }
      if (!r.res.ok) {
        var err2 = refusal(r.res.status, answer);
        err2.message = numbers[i] + ': ' + err2.message + (sent.length ? ' Already sent to ' + sent.map(function(s) { return s.to; }).join(', ') + '.' : '');
        throw err2;
      }
      var id = answer && answer.messages && answer.messages[0] && answer.messages[0].id;
      sent.push({ to: numbers[i], id: id || null });
    }
    return { channel: 'WhatsApp ' + numbers.join(', '), messages: sent };
  }
});

module.exports._numberOf = numberOf;
