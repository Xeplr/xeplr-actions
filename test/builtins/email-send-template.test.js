// email-send with a stored template (@xeplr/email): a designed email, each
// recipient's copy, tracked links and one-click unsubscribe headers — through
// the install's own sender and through the step's own SMTP connection, to a
// real SMTP server, with the template store on a real Postgres. The company
// is the run's (context), never an input. Skipped, out loud, with no Postgres.

var { test, before, after } = require('node:test');
var assert = require('node:assert/strict');
var net = require('node:net');
var crypto = require('node:crypto');
var knexLib = require('knex');
var { encrypt } = require('@xeplr/utils/isomorphic/crypto');
var { registerMTs, runWithMt } = require('@xeplr/db');
var actions = require('../..');
actions.register(require('../../lib/builtins/send-email'));
actions.register(require('../../lib/builtins/email-results'));

var DB = 'xeplr_actions_email_' + process.pid;
var admin, smtp, email, skip = null;

function smtpServer() {
  var messages = [];
  return new Promise(function(resolve) {
    var srv = net.createServer(function(socket) {
      var inData = false, buf = '';
      socket.write('220 test ESMTP\r\n');
      socket.on('data', function(chunk) {
        buf += String(chunk);
        var i;
        while ((i = buf.indexOf('\r\n')) !== -1) {
          var line = buf.slice(0, i); buf = buf.slice(i + 2);
          if (inData) { if (line === '.') { inData = false; socket.write('250 queued\r\n'); } else messages[messages.length - 1] += line + '\n'; continue; }
          if (/^(EHLO|HELO)/i.test(line)) socket.write('250-test\r\n250 OK\r\n');
          else if (/^DATA/i.test(line)) { inData = true; messages.push(''); socket.write('354 go on\r\n'); }
          else if (/^QUIT/i.test(line)) { socket.write('221 bye\r\n'); socket.end(); }
          else socket.write('250 OK\r\n');
        }
      });
    });
    srv.listen(0, '127.0.0.1', function() { resolve({ server: srv, messages: messages }); });
  });
}

var unfold = function(m) { return m.split('\n\n')[0].replace(/\n[ \t]+/g, ' '); };
var body = function(m) { return m.replace(/=\n/g, '').replace(/=([0-9A-F]{2})/g, function(x, h) { return String.fromCharCode(parseInt(h, 16)); }); };

before(async function() {
  // The test Postgres, from PG_HOST/PG_PORT/PG_USER/PG_PASSWORD (test/helpers/databases.js).
  var dbs = require('../helpers/databases');
  if (dbs.missing(['pg'])) { skip = dbs.missing(['pg']); return; }
  var PG = dbs.config('pg');
  admin = knexLib({ client: 'pg', connection: Object.assign({ database: 'postgres' }, PG) });
  await admin.raw('SELECT 1');
  await admin.raw('DROP DATABASE IF EXISTS ??', [DB]);
  process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
  var login = await encrypt(JSON.stringify({ host: PG.host, port: PG.port, user: PG.user, password: PG.password || '' }), process.env.ENCRYPTION_KEY);
  smtp = await smtpServer();
  registerMTs({ l1: { name: 'companyId', header: 'x-company-id' } });
  email = require('@xeplr/email');
  // The install's own sender: @xeplr/utils, to the test server.
  require('@xeplr/utils/lib/email').configureEmail({ provider: 'smtp', smtp: { host: '127.0.0.1', port: smtp.server.address().port, secure: false, ignoreTLS: true, from: 'shop@example.com' } });
  var log = console.log; console.log = function() {};
  try { await email.initTemplates({ connection: login, name: DB }); } finally { console.log = log; }
  email.tracking({ publicUrl: 'https://app.example.com' });
  await require('@xeplr/email/lib/templates').save({ name: 'Win-back', mtId1: 'acme', document: {
    kind: 'xeplr-email', version: 1, id: 'wb', name: 'Win-back', subject: 'We miss you, {{firstName}}',
    blocks: [
      { id: 'b1', type: 'button', props: { label: 'Shop', href: '{{shopLink}}' } },
      { id: 'b2', type: 'text', props: { text: '[Unsubscribe]({{unsubscribeLink}})' } }
    ]
  } });
  // A Table of rows that attaches the rest as CSV (ui-factory emailRowFiles).
  await require('@xeplr/email/lib/templates').save({ name: 'Orders', mtId1: 'acme', document: {
    kind: 'xeplr-email', version: 1, id: 'or', name: 'Orders', subject: 'Your orders',
    blocks: [{ id: 'b1', type: 'rows', props: { source: 'orders', max: 1, rest: 'csv', empty: 'None', columns: [{ key: 'no', label: 'Order' }, { key: 'total', label: 'Total', format: 'decimal' }] } }]
  } });
});

after(async function() {
  if (smtp) smtp.server.close();
  if (!skip) {
    await require('@xeplr/email/lib/db').close();
    await admin.raw('DROP DATABASE IF EXISTS ?? WITH (FORCE)', [DB]);
  }
  if (admin) await admin.destroy();
});

function run(input) {
  return new Promise(function(resolve, reject) {
    runWithMt({ mtId1: 'acme' }, function() { actions.runAction({ name: 'email-send', input: input }).then(resolve, reject); });
  });
}

test('through the install\'s sender: a copy each, tracked, with one-click unsubscribe headers', async function(t) {
  if (skip) return t.skip(skip);
  var r = await run({ templateName: 'Win-back', to: ['ann@example.com', 'bo@example.com'], track: true, resumeKey: 'k-1',
    templateVars: { firstName: 'Ann', shopLink: 'https://shop.example' } });
  assert.equal(r.status, 'success', r.error && r.error.message);
  assert.equal(smtp.messages.length, 2);
  assert.deepEqual(r.output.copies.map(function(c) { return c.to; }), ['ann@example.com', 'bo@example.com']);
  var code = r.output.copies[0].code;
  assert.ok(body(smtp.messages[0]).includes('href="https://app.example.com/email/c/' + code + '/0"'));
  assert.ok(unfold(smtp.messages[0]).includes('List-Unsubscribe: <https://app.example.com/email/u/' + code + '>'));
  assert.match(smtp.messages[0], /Content-Type: text\/plain/);
  var row = await require('@xeplr/email/lib/db').model().knex()('email_sends').where({ code: code }).first();
  assert.deepEqual([row.mtId1, row.resumeKey, row.waitFor, row.tracked], ['acme', 'k-1', 'click', true]);
});

test('a step that waits for the reply: the workflow\'s own key is used, nobody types {resumeKey}', async function(t) {
  if (skip) return t.skip(skip);
  var r = await new Promise(function(resolve, reject) {
    runWithMt({ mtId1: 'acme' }, function() {
      actions.runAction({ name: 'email-send', input: { templateName: 'Win-back', to: ['cy@example.com'], templateVars: { firstName: 'Cy', shopLink: 'https://shop.example' } },
        system: { resumeKey: 'wait-key-7' } }).then(resolve, reject);
    });
  });
  assert.equal(r.status, 'success', r.error && r.error.message);
  var row = await require('@xeplr/email/lib/db').model().knex()('email_sends').where({ code: r.output.copies[0].code }).first();
  assert.deepEqual([row.resumeKey, row.waitFor], ['wait-key-7', 'click'], 'the copy carries the step\'s own key: a click wakes it');
  var given = await run({ templateName: 'Win-back', to: ['dy@example.com'], resumeKey: 'typed-key', templateVars: { firstName: 'Dy', shopLink: 'https://shop.example' } });
  var row2 = await require('@xeplr/email/lib/db').model().knex()('email_sends').where({ code: given.output.copies[0].code }).first();
  assert.equal(row2.resumeKey, 'typed-key', 'one given on the step still wins');
});

test('"If it takes longer than": the step says until when it waits, and each copy expires then; refused on a step that does not wait', async function(t) {
  if (skip) return t.skip(skip);
  var before = Date.now();
  var r = await new Promise(function(resolve, reject) {
    runWithMt({ mtId1: 'acme' }, function() {
      actions.runAction({ name: 'email-send', input: { templateName: 'Win-back', to: ['vee@example.com'], tooLongAmount: 1, tooLongUnit: 'days',
        templateVars: { firstName: 'Vee', shopLink: 'https://shop.example/verify' } }, system: { resumeKey: 'verify-key-1' } }).then(resolve, reject);
    });
  });
  assert.equal(r.status, 'success', r.error && r.error.message);
  var at = new Date(r.output.tooLongAt).getTime();
  assert.ok(Math.abs(at - before - 86400000) < 5000, 'one day from now: ' + r.output.tooLongAt);
  var row = await require('@xeplr/email/lib/db').model().knex()('email_sends').where({ code: r.output.copies[0].code }).first();
  assert.equal(new Date(row.expiresAt).getTime(), at, 'the copy expires when the wait ends');
  var none = await new Promise(function(resolve, reject) {
    runWithMt({ mtId1: 'acme' }, function() {
      actions.runAction({ name: 'email-send', input: { templateName: 'Win-back', to: ['wes@example.com'], templateVars: { firstName: 'W', shopLink: 'https://shop.example' } },
        system: { resumeKey: 'verify-key-2' } }).then(resolve, reject);
    });
  });
  assert.equal(none.output.tooLongAt, undefined, 'blank: no limit');
  var refused = await run({ templateName: 'Win-back', to: ['xi@example.com'], tooLongAmount: 2, templateVars: { firstName: 'X', shopLink: 'https://shop.example' } });
  assert.equal(refused.status, 'failed');
  assert.match(refused.error.message, /must wait for the reply/);
});

test('a campaign: each customer\'s copy, sent in its own child run, read back from the top run by Email results', async function(t) {
  if (skip) return t.skip(skip);
  var inAcme = function(fn) { return new Promise(function(resolve, reject) { runWithMt({ mtId1: 'acme' }, function() { fn().then(resolve, reject); }); }); };
  var camp = 'camp_' + Date.now().toString(36);
  // "Go one by one": two child runs, one customer each, the same campaign run.
  var send = function(childRun, to, who) {
    return inAcme(function() { return actions.runAction({ name: 'email-send', input: { templateName: 'Win-back', to: [to], track: true, who: who,
      templateVars: { firstName: who, shopLink: 'https://shop.example' } }, system: { runId: childRun, campaignRunId: camp, stepKey: 'mail1' } }); });
  };
  var a = await send('child_a', 'kim@example.com', 'cust1');
  var b = await send('child_b', 'lee@example.com', 'cust2');
  assert.equal(a.status, 'success', a.error && a.error.message);
  assert.equal(a.output.sendKey, camp + '_mail1', 'the copy is kept under the campaign\'s run and the step');
  assert.equal(b.output.sendKey, a.output.sendKey, '...the same for every customer, whatever child run sent it');
  var res = await inAcme(function() { return actions.runAction({ name: 'email-results', input: { step: 'mail1' }, system: { runId: camp, campaignRunId: camp, stepKey: 'check' } }); });
  assert.equal(res.status, 'success', res.error && res.error.message);
  assert.deepEqual(res.output.rows.map(function(r) { return [r.who, r.email]; }), [['cust1', 'kim@example.com'], ['cust2', 'lee@example.com']], 'both customers, by who they are');
  assert.deepEqual([res.output.count, res.output.opened, res.output.clicked, res.output.answered], [2, 0, 0, 0]);
  var none = await inAcme(function() { return actions.runAction({ name: 'email-results', input: { step: 'mail9' }, system: { campaignRunId: camp, stepKey: 'check' } }); });
  assert.equal(none.output.count, 0, 'a step that sent nothing: no rows');
  var noStep = await inAcme(function() { return actions.runAction({ name: 'email-results', input: {}, system: { campaignRunId: camp } }); });
  assert.equal(noStep.status, 'failed', 'which step must be said');
});

test('a Table of rows past its limit: the whole list attached as a file, the scratch copy gone after', async function(t) {
  if (skip) return t.skip(skip);
  var m = await import('@xeplr/ui-factory/model');
  if (typeof m.emailRowFiles !== 'function') return t.skip('needs @xeplr/ui-factory with emailRowFiles');
  var before = smtp.messages.length;
  var r = await run({ templateName: 'Orders', to: ['ann@example.com'], templateVars: { orders: [{ no: 'SO-1', total: 10 }, { no: 'SO-2', total: 2.5 }, { no: 'SO-3', total: 7 }] } });
  assert.equal(r.status, 'success', r.error && r.error.message);
  var sent = smtp.messages[before];
  assert.match(sent, /filename="?orders\.csv"?/);
  var b64 = /Content-Disposition: attachment[^\n]*\n(?:[^\n]+\n)*\n([A-Za-z0-9+\/=\n]+)/.exec(sent);
  var csv = b64 ? Buffer.from(b64[1].replace(/\n/g, ''), 'base64').toString('utf8') : body(sent);
  assert.ok(/Order,Total/.test(csv) && /SO-3/.test(csv), 'every row is in the file: ' + csv.slice(0, 200));
  assert.ok(body(sent).includes('and 2 more'), 'the copy says how many more');
  var left = await new Promise(function(resolve) {
    runWithMt({ mtId1: 'acme' }, function() {
      var scratch = require('../../lib/dataDir').scratch();
      resolve(require('fs').readdirSync(scratch).filter(function(n) { return /^email-rows-/.test(n); }));
    });
  });
  assert.deepEqual(left, [], 'the written file is removed once sent');
});

test('a form offers the designed emails and lists their values as a table', function() {
  var def = actions.get('email-send');
  var name = def.inputSchema.find(function(f) { return f.name === 'templateName'; });
  var vars = def.inputSchema.find(function(f) { return f.name === 'templateVars'; });
  assert.equal(name.optionsFrom, 'emailTemplates');
  assert.ok(/Write it here/.test(name.noneLabel));
  assert.deepEqual([vars.control, vars.suggestFrom, vars.suggestWith.name], ['parameters', 'emailTemplateValues', 'templateName']);
});

test('through the step\'s own SMTP connection: the same copies and headers', async function(t) {
  if (skip) return t.skip(skip);
  var before = smtp.messages.length;
  var r = await run({ templateName: 'Win-back', to: ['cy@example.com'], useCustomConnection: true,
    connection: { host: '127.0.0.1', port: smtp.server.address().port, secure: false, ignoreTLS: true, from: 'desk@example.com' },
    templateVars: { firstName: 'Cy', shopLink: 'https://shop.example' } });
  assert.equal(r.status, 'success', r.error && r.error.message);
  var m = smtp.messages[before];
  assert.match(m, /^From: desk@example\.com$/m);
  assert.ok(unfold(m).includes('List-Unsubscribe-Post: List-Unsubscribe=One-Click'), 'a design with an unsubscribe link is marketing');
  assert.doesNotMatch(body(m), /\/email\/c\//, 'not tracked unless ticked');
  assert.equal(r.output.accepted[0], 'cy@example.com');
});

test('a hand-written template cannot be tracked; a step input never sets headers', async function(t) {
  if (skip) return t.skip(skip);
  await require('@xeplr/email/lib/templates').save({ name: 'Plain', subject: 'Hi {{name}}', html: '<p>Hi {{name}}</p>' });
  var r = await run({ templateName: 'Plain', to: ['a@example.com'], track: true, templateVars: { name: 'A' } });
  assert.equal(r.status, 'failed');
  assert.match(r.error.message, /hand-written HTML/);
  var before = smtp.messages.length;
  var ok = await run({ templateName: 'Plain', to: ['a@example.com', 'b@example.com'], templateVars: { name: 'A' }, headers: { Bcc: 'x@evil.example' } });
  assert.equal(ok.status, 'success', ok.error && ok.error.message);
  assert.equal(smtp.messages.length, before + 1, 'untracked: one message for everyone');
  assert.doesNotMatch(smtp.messages[before], /^Bcc:/m);
});
