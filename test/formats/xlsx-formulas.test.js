// The .xlsx writer's formulas: { formula } in a row is written as a formula
// cell, {row} / {first} / {prev} filled in, in the column's number format.
var { test } = require('node:test');
var assert = require('node:assert/strict');
var fs = require('fs');
var os = require('os');
var path = require('path');
var fflate = require('fflate');
var { getWriter } = require('../../lib/formats/writers');

test('a formula cell: {row}, {first} and {prev} become row numbers; text in it is escaped', async function() {
  var file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'xlsx-f-')), 'pay.xlsx');
  var w = getWriter('xlsx').open(file, { title: 'Salary sheet', columns: [
    { header: 'Person' }, { header: 'Paid days', kind: 'number' }, { header: 'Monthly salary', kind: 'number', numFmt: '#,##0' }, { header: 'Amount', kind: 'number', numFmt: '#,##0.00' }
  ] });
  await w.writeRow({ values: ['Asha', 28.5, null, { formula: '=ROUND(C{row}/30*B{row},2)' }] });
  await w.writeRow({ values: ['Ravi', 30, 30000, { formula: 'C{row}/30*B{row}' }] });
  await w.writeRow({ values: ['Total', null, null, { formula: 'SUM(D{first}:D{prev})' }], kind: 'total' });
  await w.writeRow({ values: ['Odd', null, null, { formula: 'IF(A{row}<>"a&b",1,0)' }] });
  await w.close();
  var sheet = fflate.strFromU8(fflate.unzipSync(fs.readFileSync(file))['xl/worksheets/sheet1.xml']);
  var head = Number(/<row r="(\d+)"[^>]*>(?:(?!<\/row>).)*Person/.exec(sheet)[1]);
  var first = head + 1;
  assert.match(sheet, new RegExp('<f>ROUND\\(C' + first + '/30\\*B' + first + ',2\\)</f>'));
  assert.match(sheet, new RegExp('<f>C' + (first + 1) + '/30\\*B' + (first + 1) + '</f>'));
  assert.match(sheet, new RegExp('<f>SUM\\(D' + first + ':D' + (first + 1) + '\\)</f>'));
  assert.match(sheet, /<f>IF\(A\d+&lt;&gt;&quot;a&amp;b&quot;,1,0\)<\/f>/);
  assert.ok(!/<c r="C\d+"[^>]*><v>null/.test(sheet), 'a blank salary is an empty cell to type in');
});
