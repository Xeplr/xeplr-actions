// Every test process gets a data root of its own, and an application, as an
// app does at boot (XEPLR_DATA_DIR in env.required.js, registerApplication).
// No tenancy is registered, so the app is one tenant: <root>/<app>. A test
// that needs tenants registers them itself (test/data-dir.test.js).
var fs = require('fs');
var os = require('os');
var path = require('path');
if (!process.env.XEPLR_DATA_DIR) {
  process.env.XEPLR_DATA_DIR = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xeplr-data-')));
}
require('@xeplr/db').registerApplication('xeplr-actions-test');

// DuckDB opens a file only inside the tenant's folder (drivers/db/duckdb.js
// "A file is opened only inside its root"), so the temporary files tests make
// with os.tmpdir() live in there too — and their children inherit it.
// A test that needs a folder OUTSIDE every tenant's takes the system one.
if (!process.env.XEPLR_TEST_OUTSIDE_DIR) process.env.XEPLR_TEST_OUTSIDE_DIR = fs.realpathSync(os.tmpdir());
var tmp = path.join(process.env.XEPLR_DATA_DIR, 'xeplr-actions-test', '.tmp');
fs.mkdirSync(tmp, { recursive: true });
process.env.TMPDIR = fs.realpathSync(tmp);
