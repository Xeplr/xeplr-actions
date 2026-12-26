// email-send action — send one message over SMTP.
//
// Peer dep: `nodemailer`, lazy-required inside the driver so a read-only
// deployment never has to install it.
//
// ATTACHMENTS are { filename, path } or { filename, content } — which is why
// the output of email-download-attachments (`saved[]`, each with filename +
// path) can be passed straight back in to forward what was just downloaded.
//
// A PATH IS A FILE IN THE TENANT'S OWN FOLDER (lib/dataDir.js), never anywhere
// on the server and never an address: nodemailer reads whatever `path` names,
// a file or a URL, so an unchecked one would mail the server's own settings to
// anyone, or fetch an internal address. `href` is refused for the same reason,
// and the body must be text — nodemailer reads `html: { path }` from disk too.
//
// `accepted` / `rejected` are both returned. SMTP accepts per-recipient, so a
// send can succeed at the protocol level while dropping half its recipients;
// reporting only success would hide that.

var emailDrivers = require('../drivers/email');
var dataDir = require('../dataDir');

function bad(message) {
  var err = new Error(message);
  err.code = 'PATH_NOT_ALLOWED';
  return err;
}

/** Each attachment, with its path checked; anything that would read elsewhere refused. */
function safeAttachments(list) {
  if (list === undefined || list === null) return list;
  if (!Array.isArray(list)) throw bad('Attachments must be a list of { filename, path } or { filename, content }.');
  return list.map(function(a, i) {
    if (!a || typeof a !== 'object') throw bad('Attachment ' + (i + 1) + ' must be { filename, path } or { filename, content }.');
    if (a.href !== undefined || a.raw !== undefined) throw bad('Attachment ' + (i + 1) + ' names an address; attach a file from this company\'s folder instead.');
    var out = {};
    ['filename', 'content', 'contentType', 'encoding', 'cid', 'contentDisposition'].forEach(function(k) { if (a[k] !== undefined) out[k] = a[k]; });
    if (a.path !== undefined) out.path = dataDir.resolve(String(a.path), 'Attachment ' + (i + 1));
    if (out.path === undefined && out.content === undefined) throw bad('Attachment ' + (i + 1) + ' has neither a path nor content.');
    return out;
  });
}

function textOnly(value, what) {
  if (value !== undefined && value !== null && typeof value !== 'string') throw bad('The ' + what + ' must be text.');
}
var emailConfig = require('../drivers/email/config');

function tenant() {
  try {
    var mt = require('@xeplr/db').getMtContext();
    return mt || {};
  } catch (_) { return {}; }
}

/**
 * THE ROWS A TABLE ATTACHES (an email's Table of rows set to attach the rest:
 * @xeplr/email messagesFor `files`): each written as Excel or CSV in the
 * company's scratch folder, attached, and the folder removed once sent.
 * → { dir, attachments: [{ filename, path }] }
 */
async function writeRowFiles(files) {
  if (!files || !files.length) return { dir: null, attachments: [] };
  var fsp = require('fs/promises');
  var path = require('path');
  var writers = require('../formats/writers');
  var dir = await fsp.mkdtemp(path.join(dataDir.scratch(), 'email-rows-'));
  var attachments = [];
  try {
    for (var i = 0; i < files.length; i++) {
      var f = files[i];
      var file = path.join(dir, String(f.filename).replace(/[^\w.-]+/g, '_'));
      var columns = f.columns || [];
      var out = writers.getWriter(f.format === 'xlsx' ? 'xlsx' : 'csv').open(file, { columns: columns.map(function(c) {
        return { header: c.label || c.key, kind: c.format === 'number' || c.format === 'decimal' ? 'number' : c.format === 'date' ? 'date' : 'text' };
      }) });
      for (var r = 0; r < (f.rows || []).length; r++) {
        var row = f.rows[r] || {};
        await out.writeRow({ values: columns.map(function(c) { return row[c.key] === undefined ? null : row[c.key]; }) });
      }
      await out.close();
      attachments.push({ filename: f.filename, path: file });
    }
  } catch (err) {
    await fsp.rm(dir, { recursive: true, force: true }).catch(function() {});
    throw err;
  }
  return { dir: dir, attachments: attachments };
}

/**
 * A stored template: each recipient's copy from @xeplr/email (one message
 * for everyone when nothing is tracked), each sent the way the step sends —
 * the install's sender or the step's own connection. The company is the
 * run's (context), never an input.
 */
/**
 * WHICH CAMPAIGN STEP SENT IT: "<campaignRunId>_<stepKey>" in a workflow —
 * the run at the top of a "Go one by one", so every customer's copy is found
 * again under one key (Email results). Null outside a workflow.
 */
function sendKeyOf(system) {
  var s = system || {};
  var run = s.campaignRunId || s.runId;
  return run && s.stepKey ? String(run) + '_' + String(s.stepKey) : null;
}

var UNITS = { minutes: 60000, hours: 3600000, days: 86400000 };

/**
 * Until when the step waits ("If it takes longer than"), as an ISO time, or
 * null for no limit. Only a step that waits has a limit to keep.
 */
function limitOf(input, waiting) {
  var amount = input.tooLongAmount;
  if (amount === undefined || amount === null || amount === '') return null;
  var n = Number(amount);
  if (!isFinite(n) || n <= 0) throw new Error('email-send: "If it takes longer than" must be a number above zero, not "' + amount + '".');
  var per = UNITS[input.tooLongUnit || 'days'];
  if (!per) throw new Error('email-send: the unit is minutes, hours or days, not "' + input.tooLongUnit + '".');
  if (!waiting) throw new Error('email-send: "If it takes longer than" is how long the workflow waits for a click, so the step must wait for the reply.');
  return new Date(Date.now() + Math.round(n * per)).toISOString();
}

async function sendCopies(email, input, system) {
  var mt = tenant();
  var key = sendKeyOf(system);
  var made = await email.messagesFor(input.templateName, input.to, input.templateVars || {}, {
    track: Boolean(input.track), resumeKey: input.resumeKey || undefined, waitFor: input.waitFor || undefined,
    mtId1: mt.mtId1, mtId2: mt.mtId2,
    // Each copy kept under its campaign step, with whose it is (Email results).
    sendKey: key || undefined, who: input.who === '' || input.who === undefined ? undefined : input.who,
    // The wait's end: copies clicked after it say "expired" (@xeplr/email 1.8).
    expiresAt: input.tooLongAt || undefined
  });
  var provider = emailDrivers.getOutboundProvider(input.emailType);
  var useSystem = emailConfig.usesSystemSender(input);
  provider.checkRequires('email-send', { useSystem: useSystem });
  var conn = useSystem ? null : emailConfig.resolveOutbound(input);
  var rowFiles = await writeRowFiles(made.files);
  var attachments = rowFiles.attachments.length ? (input.attachments || []).concat(rowFiles.attachments) : input.attachments;
  var results = [];
  try {
    for (var i = 0; i < made.messages.length; i++) {
      var m = made.messages[i];
      var one = Object.assign({}, input, { to: m.to, subject: m.subject, html: m.html, text: useSystem ? undefined : m.text, attachments: attachments });
      var r = await provider.send(conn, one, useSystem, { text: m.text, headers: m.headers });
      results.push({ to: m.to, code: m.code || null, result: r });
    }
  } finally {
    if (rowFiles.dir) await require('fs/promises').rm(rowFiles.dir, { recursive: true, force: true }).catch(function() {});
  }
  var first = results.length ? results[0].result : {};
  return Object.assign({}, first, {
    sent: results.length > 0,
    accepted: [].concat.apply([], results.map(function(x) { return x.result.accepted || []; })),
    rejected: [].concat.apply([], results.map(function(x) { return x.result.rejected || []; })),
    // Each tracked copy's code (trackingStatus), and whoever was skipped
    // (unsubscribed from this company's marketing mail).
    copies: results.filter(function(x) { return x.code; }).map(function(x) { return { to: x.to[0], code: x.code }; }),
    skipped: made.skipped,
    // Where its results are found again (Email results reads them by it).
    sendKey: key
  }, input.tooLongAt ? {
    // Until when the step waits: the engine wakes it then with tooLong.
    tooLongAt: input.tooLongAt
  } : {});
}

module.exports = {
  name: 'email-send',
  sendKeyOf: sendKeyOf,
  // What it hands on, with example values: it writes, so it is never previewed.
  example: { sent: true, messageId: '<4182@mail.acme.com>', accepted: ['asha@acme.com'], rejected: [], response: '250 OK' },
  description: 'Send an email over SMTP. Attachments accept { filename, path } descriptors, ' +
               'so email-download-attachments output can be forwarded directly.',
  requires: [],   // nodemailer checked at runtime

  // ORDERED THE WAY THE DECISIONS ARE ACTUALLY MADE. Which server sends this
  // comes first, because it is the only answer that changes what the rest of
  // the form means — and it is one tick, which either ends the subject there
  // or opens a connection box. Then what to say, then who else gets a copy.
  //
  // Two ways to keep the form short, and they are not the same thing:
  //
  //   showWhen  the field is not asked AT ALL right now. Choosing a template
  //             means there is no subject to write, so the subject box is
  //             gone rather than sitting there collecting a discarded value.
  //
  //   group     the field is always legitimate, just rarely wanted. cc, bcc,
  //             reply-to, attachments — real inputs, none of them what you
  //             opened the step for. Same group name → one collapsed section.
  //
  // Both are layout only; @xeplr/schema-handler validates every field the same
  // way regardless (see its validate.js).
  inputSchema: [
    { name: 'useCustomConnection', type: 'boolean', default: false, order: 1,
      description: 'Off: send through this install\'s email service. On: supply your own SMTP connection below.' },
    { name: 'connection', type: 'object', order: 2,
      showWhen: { field: 'useCustomConnection', equals: true },
      description: '{ host, port, secure, user, password, from, replyTo, envelopeFrom, tls? }' },

    // A stored template replaces subject+html entirely: pick "User
    // Registration" and supply its variables, instead of restating the same
    // message in every workflow that sends it. Templates live in the EMAIL
    // service (@xeplr/email) because everything here sends mail — one store,
    // every product.
    // A form offers the host's designed emails (`optionsFrom`), the empty
    // choice reading "Write it here"; their values are then a table, one row
    // per {{value}} the chosen email uses (`control: 'parameters'`, names from
    // the host's `emailTemplateValues`, asked with the email's name).
    { name: 'templateName', type: 'string', order: 3, label: 'The email',
      optionsFrom: 'emailTemplates', noneLabel: 'Write it here (no designed email)',
      description: 'Name of a stored email template. Leave empty to write the subject and body here instead.' },
    { name: 'templateVars', type: 'object', order: 4, label: 'Its values',
      control: 'parameters', suggestFrom: 'emailTemplateValues', suggestWith: { name: 'templateName' },
      showWhen: { field: 'templateName', isSet: true },
      description: 'Values for the template\'s {{variables}}, e.g. { "firstName": "{params.name}" }.' },
    { name: 'to',          type: 'array',  required: true, order: 5,
      description: 'Recipient addresses. A bare string is accepted and wrapped.' },
    { name: 'subject',     type: 'string', order: 6,
      showWhen: { field: 'templateName', isSet: false },
      description: 'Message subject. Required unless a template supplies it.' },
    { name: 'html',        type: 'string', order: 7, multiline: true,
      showWhen: { field: 'templateName', isSet: false },
      description: 'HTML body. Required unless a template supplies it.' },

    { name: 'text',        type: 'string', order: 8, multiline: true, group: 'Message options',
      showWhen: { field: 'templateName', isSet: false },
      description: 'Plain-text body, as an alternative to html.' },
    { name: 'attachments', type: 'array',  order: 9, group: 'Message options',
      description: 'Files to attach, e.g. [{ filename, path }] — path in this company\'s data folder, such as {steps.save.output.filePath}.' },

    { name: 'cc',          type: 'array',  order: 10, group: 'More addresses',
      description: 'CC addresses.' },
    { name: 'bcc',         type: 'array',  order: 11, group: 'More addresses',
      description: 'BCC addresses.' },
    { name: 'from',        type: 'string', order: 12, group: 'More addresses',
      description: 'Sender address. Falls back to connection.from.' },
    { name: 'replyTo',     type: 'string', order: 13, group: 'More addresses',
      description: 'Reply-To address. Falls back to connection.replyTo, then from.' },

    // TRACKING — a designed template only (@xeplr/email ≥ 1.1). An email
    // whose design has "Track opens and clicks" on (on for a new one,
    // @xeplr/email 1.9) is tracked whatever this says; ticking it tracks one
    // whose design has it off. A password reset or an invoice: switch it off
    // in the design, since tracking rewrites links. Each recipient then gets their own copy.
    { name: 'track',       type: 'boolean', default: false, order: 14, group: 'Tracking',
      showWhen: { field: 'templateName', isSet: true },
      description: 'Count opens and clicks of each recipient\'s copy. An email designed with "Track opens and clicks" on is counted anyway; tick this for one designed with it off. Only for a template made in the email designer.' },
    { name: 'waitFor',     type: 'string', order: 15, group: 'Tracking', options: ['click', 'open'],
      showWhen: { field: 'templateName', isSet: true },
      description: 'When the workflow waits on this mail: wake it on the first click (the reliable one), or the first open.' },
    { name: 'resumeKey',   type: 'string', order: 16, group: 'Tracking',
      showWhen: { field: 'templateName', isSet: true },
      description: 'Set by the workflow when the step waits for the reply (no need to type it): a click on this mail wakes the step.' },
    // WHOSE COPY: a customer id, an order no. — usually the row a "Go one by
    // one" is on ({item.custId}), so a campaign's results say who, not just
    // which address (Email results).
    { name: 'who', type: 'string', order: 17, label: 'Who this is',
      showWhen: { field: 'templateName', isSet: true },
      description: 'Whose email this is, e.g. {item.custId}: the campaign\'s results name them by it.' },
    // "IF IT TAKES LONGER THAN" — the Wait box's limit, for this step's wait
    // on a click. Blank: it waits as long as it takes (a marketing mail).
    // Set: the engine takes the step's "Took too long" arrow then, and a
    // click after it shows "This link has expired" (a sign-up link).
    { name: 'tooLongAmount', type: 'number', order: 18, group: 'Tracking', label: 'If it takes longer than',
      showWhen: { field: 'templateName', isSet: true },
      description: 'When the workflow waits on this mail: stop waiting after this long, take "Took too long", and the links expire. Blank: no limit.' },
    { name: 'tooLongUnit', type: 'string', order: 19, group: 'Tracking', label: 'Unit', default: 'days',
      options: ['minutes', 'hours', 'days'],
      showWhen: { field: 'templateName', isSet: true } }
  ],

  execute: async function(ctx) {
    var input = ctx.input || {};
    // Before anything is opened or rendered: a body that is not text, or an
    // attachment outside this company's folder, is refused here.
    textOnly(input.html, 'body (html)');
    textOnly(input.text, 'body (text)');
    if (input.attachments !== undefined) input = Object.assign({}, input, { attachments: safeAttachments(input.attachments) });

    // A template supplies subject/html/text; anything typed on the step is
    // OVERRIDDEN rather than merged, so "which subject actually went out" has
    // one answer. @xeplr/email is an optional peer — an install that never
    // uses templates does not need it, and only a step naming one hits this.
    if (input.templateName) {
      var email;
      try {
        email = require('@xeplr/email');
      } catch (_) {
        throw new Error("email-send: templateName is set but '@xeplr/email' is not installed. Install it, or write the subject and body on the step.");
      }
      if (!email.templatesReady || !email.templatesReady()) {
        throw new Error('email-send: the template store is not initialised — the host must call initTemplates() at boot (see @xeplr/email).');
      }
      // A step that WAITS for the reply ("Wait for it to finish or reply")
      // is handed its own key by the workflow (system.resumeKey): the mail
      // carries it, so a click — an Answer button — wakes this step. Nobody
      // types {resumeKey}; one given on the step still wins.
      var waitKey = input.resumeKey || ((ctx.system || {}).resumeKey) || undefined;
      if (waitKey && !input.resumeKey) input = Object.assign({}, input, { resumeKey: waitKey });
      var until = limitOf(input, Boolean(waitKey));
      if (until) input = Object.assign({}, input, { tooLongAt: until });
      if (typeof email.messagesFor === 'function') return sendCopies(email, input, ctx.system);
      if (input.track || input.resumeKey) throw new Error('email-send: tracking needs @xeplr/email 1.1 or later.');
      var rendered = await email.renderTemplate(input.templateName, input.templateVars || {});
      input = Object.assign({}, input, {
        subject: rendered.subject,
        html: rendered.html,
        text: rendered.text
      });
    }

    var provider = emailDrivers.getOutboundProvider(input.emailType);
    // 'system' hands off to the install's configured sender (which may not be
    // SMTP at all), so there is no connection to resolve and no SMTP library
    // to require. 'custom' builds a transport from the step's own connection.
    var useSystem = emailConfig.usesSystemSender(input);
    provider.checkRequires('email-send', { useSystem: useSystem });
    var conn = useSystem ? null : emailConfig.resolveOutbound(input);
    return provider.send(conn, input, useSystem);
  }
};
