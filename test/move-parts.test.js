// SOURCES.PARTS — the parts a source holds, each readable on its own: a real
// two-sheet .xlsx (one file, a folder's first matching one), a CSV (none),
// and a Google Sheet's tabs asked of a local server that answers as the Sheets
// API does (the live account test is connectors.live.test.js). No database.
var test = require('node:test');
var assert = require('node:assert');
var fsp = require('fs/promises');
var path = require('path');
var http = require('http');
var dataDir = require('../lib/dataDir');
var sources = require('../lib/move/readers');

async function writeFile(name, text) {
  var dir = await fsp.mkdtemp(path.join(dataDir.tenantFolder(), 'parts-'));
  var file = path.join(dir, name);
  await fsp.writeFile(file, text);
  return file;
}

// A real .xlsx with two sheets, inline strings — the way a workbook with tabs is stored.
function writeTwoSheets(file) {
  var fflate = require('fflate');
  var sheet = function(rows) {
    return '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
      rows.map(function(r, i) { return '<row r="' + (i + 1) + '">' + r.map(function(v, j) {
        return '<c r="' + String.fromCharCode(65 + j) + (i + 1) + '" t="inlineStr"><is><t>' + v + '</t></is></c>'; }).join('') + '</row>'; }).join('') +
      '</sheetData></worksheet>';
  };
  var ws = 'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml';
  var files = {
    '[Content_Types].xml': '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="' + ws + '"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="' + ws + '"/></Types>',
    '_rels/.rels': '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
    'xl/workbook.xml': '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
      'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Orders" sheetId="1" r:id="rId1"/><sheet name="Customers" sheetId="2" r:id="rId2"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/></Relationships>',
    'xl/worksheets/sheet1.xml': sheet([['order_id', 'city'], ['1', 'Pune']]),
    'xl/worksheets/sheet2.xml': sheet([['name', 'tier'], ['Asha', 'gold'], ['Ravi', 'silver']])
  };
  var zipped = {};
  Object.keys(files).forEach(function(k) { zipped[k] = fflate.strToU8(files[k]); });
  return fsp.writeFile(file, Buffer.from(fflate.zipSync(zipped)));
}

test('parts: an Excel file\'s sheets (one file, or a folder\'s first); no parts for a CSV', async function() {
  var csv = await writeFile('a.csv', 'a,b\n1,2\n');
  var dir = path.dirname(csv);
  var book = path.join(dir, 'book_1.xlsx');
  await writeTwoSheets(book);
  assert.deepStrictEqual(await sources.parts('files', { sourceType: 'local', sourcePath: book, format: 'excel' }), ['Orders', 'Customers']);
  assert.deepStrictEqual(await sources.parts('files', { sourceType: 'local', folder: dir, pattern: 'book_*.xlsx', format: 'excel' }), ['Orders', 'Customers']);
  assert.deepStrictEqual(await sources.parts('files', { sourceType: 'local', folder: dir, pattern: 'none_*.xlsx', format: 'excel' }), []);
  assert.strictEqual(await sources.parts('files', { sourceType: 'local', sourcePath: csv, format: 'csv' }), null);
  assert.strictEqual(await sources.parts('shopify', {}), null);
  // …and each sheet reads on its own, as a tab of a move would.
  var got = await sources.sample('files', { sourceType: 'local', sourcePath: book, format: 'excel', formatConfig: { sheet: 'Customers' } }, {}, 10);
  assert.deepStrictEqual(got.columns, ['name', 'tier']);
  assert.strictEqual(got.rows.length, 2);
});

test('parts: a Google Sheet\'s tabs, in their order, through the saved connection', async function() {
  var asked = null;
  var server = http.createServer(function(req, res) {
    asked = req.url;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ sheets: [{ properties: { title: 'Q1' } }, { properties: { title: 'Q2' } }] }));
  });
  await new Promise(function(r) { server.listen(0, '127.0.0.1', r); });
  try {
    var conn = { baseUrl: 'http://127.0.0.1:' + server.address().port + '/v4', auth: { type: 'apiKey', in: 'query', name: 'key', value: 'k' } };
    var tabs = await sources.parts('google-sheets', { connection: conn, spreadsheet: 'https://docs.google.com/spreadsheets/d/abc123/edit' });
    assert.deepStrictEqual(tabs, ['Q1', 'Q2']);
    assert.match(asked, /^\/v4\/spreadsheets\/abc123\?/);
    assert.match(asked, /fields=sheets\.properties\.title/);
  } finally { server.close(); }
});
