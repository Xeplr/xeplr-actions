// email-results — WHO DID WHAT WITH A CAMPAIGN'S EMAIL: one row per copy a
// "Send an email" step of this workflow sent, in this company.
//
// Which step: picked from the flow's own steps (`step`, its key) — never a
// template name or a date. The copies are found under "<campaignRunId>_<step>"
// (send-email's sendKey): the run at the top of a "Go one by one", so every
// customer's copy is there even though each was sent in its own child run.
//
// Each row: { who, email, sentAt, opened, openedAt, clicked, clickedAt,
// answer, comment, unsubscribed }. People only — a scanner's click or Apple
// Mail opening everything by itself is not in opened / clicked. Then a
// Condition splits them, or Write to a database sets your own table's flags.
var sendEmail = require('./send-email');

function tenant() {
  try { return require('@xeplr/db').getMtContext() || {}; } catch (_) { return {}; }
}

module.exports = {
  name: 'email-results',
  label: 'Email results',
  description: 'Who opened, clicked or answered an email a step of this flow sent: one row per person.',
  readOnly: true,
  requires: [],   // @xeplr/email checked at run
  inputSchema: [
    // pickSteps: a designer ticks the flow's step, stored as its key.
    { name: 'step', type: 'string', required: true, order: 1, pickSteps: true, label: 'Results of',
      description: 'The "Send an email" step of this flow whose copies to look at.' }
  ],
  example: {
    rows: [{ who: 'cust1', email: 'asha@acme.com', sentAt: '2026-12-24T10:02:00.000Z', opened: true, openedAt: '2026-12-24T11:40:00.000Z',
      clicked: true, clickedAt: '2026-12-24T11:41:00.000Z', answer: 'Yes', comment: null, unsubscribed: false }],
    count: 1, opened: 1, clicked: 1, answered: 1
  },
  outputSchema: [
    { name: 'rows', type: 'array' }, { name: 'count', type: 'number' },
    { name: 'opened', type: 'number' }, { name: 'clicked', type: 'number' }, { name: 'answered', type: 'number' }
  ],
  execute: async function(ctx) {
    var input = ctx.input || {};
    var step = String(input.step || '').split(',')[0].trim();
    if (!step) throw new Error('email-results: pick the "Send an email" step whose results to read.');
    var email;
    try { email = require('@xeplr/email'); } catch (_) { throw new Error("email-results: '@xeplr/email' is not installed."); }
    if (typeof email.sendResults !== 'function') throw new Error('email-results: needs @xeplr/email 1.7 or later.');
    var key = sendEmail.sendKeyOf(Object.assign({}, ctx.system || {}, { stepKey: step }));
    if (!key) throw new Error('email-results: runs in a workflow, which says which campaign it is.');
    var mt = tenant();
    var rows = await email.sendResults(key, { mtId1: mt.mtId1, mtId2: mt.mtId2 });
    return {
      rows: rows, count: rows.length,
      opened: rows.filter(function(r) { return r.opened; }).length,
      clicked: rows.filter(function(r) { return r.clicked; }).length,
      answered: rows.filter(function(r) { return r.answer; }).length
    };
  }
};
