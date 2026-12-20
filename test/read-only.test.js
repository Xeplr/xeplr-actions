// readOnly: an action may say it only reads. Kept and listed, false unless
// declared, and anything but true/false refused at register.
// Run: node --test test/read-only.test.js
var test = require('node:test');
var assert = require('node:assert');
var actions = require('../index');

test('an action that says it only reads keeps it, and is listed with it', function() {
  actions.clear();
  actions.register({ name: 'countRows', readOnly: true, execute: function() { return 3; } });
  actions.register({ name: 'saveRow', execute: function() {} });
  var byName = Object.fromEntries(actions.list().map(function(a) { return [a.name, a]; }));
  assert.equal(byName.countRows.readOnly, true);
  assert.equal(byName.saveRow.readOnly, false, 'not declared = not read-only');
  assert.equal(actions.get('countRows').readOnly, true);
  assert.equal(actions.get('saveRow').readOnly, false);
});

test('readOnly that is not true or false is refused at register', function() {
  actions.clear();
  assert.throws(function() { actions.register({ name: 'x', readOnly: 'yes', execute: function() {} }); }, /readOnly/);
  assert.throws(function() { actions.register({ name: 'y', readOnly: 1, execute: function() {} }); }, /readOnly/);
  assert.equal(actions.has('x') || actions.has('y'), false);
});
