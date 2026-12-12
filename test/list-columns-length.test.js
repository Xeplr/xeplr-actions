// db-list-columns says how long each column may be (maxLength), on real
// servers — the length is what tells SQL Server's nvarchar(max) from
// nvarchar(50), which a warehouse copy leaves out by default.
//
//   the test databases from PG_*, MYSQL_*, MSSQL_* (test/helpers/databases.js);
// one whose HOST is not set is skipped, and says so.
var test = require('node:test');
var assert = require('node:assert');
var { getDriver } = require('../lib/drivers/db');

var dbs = require('./helpers/databases');
// Each in a database the other suites use: Postgres' own, SQL Server's
// tempdb, and MySQL's test database (made here if missing).
var KIND = { postgres: 'pg', mysql: 'mysql', mssql: 'mssql' };
var DATABASE = { postgres: 'postgres', mysql: 'xeplr_actions_test', mssql: 'tempdb' };

var CASES = [
  { type: 'postgres', ddl: 'CREATE TABLE xa_len_t (a int, b varchar(50), c text, d character(4))',
    want: { a: null, b: 50, c: null, d: 4 } },
  { type: 'mysql', ddl: 'CREATE TABLE xa_len_t (a int, b varchar(50), c longtext, d char(4))',
    want: { a: null, b: 50, c: 4294967295, d: 4 } },
  { type: 'mssql', ddl: 'CREATE TABLE xa_len_t (a int, b nvarchar(50), c nvarchar(max), d varbinary(max))',
    want: { a: null, b: 50, c: -1, d: -1 } }
];

CASES.forEach(function(k) {
  test(k.type + ': each column\'s maxLength', { skip: dbs.missing([KIND[k.type]]) || false }, async function() {
    var driver = getDriver(k.type);
    if (k.type === 'mysql') {
      var server = await driver.connect(dbs.config('mysql'));
      try { await driver.query(server, 'CREATE DATABASE IF NOT EXISTS xeplr_actions_test', []); } finally { await driver.close(server); }
    }
    var pool = await driver.connect(dbs.config(KIND[k.type], DATABASE[k.type]));
    var drop = k.type === 'mssql' ? "IF OBJECT_ID('xa_len_t') IS NOT NULL DROP TABLE xa_len_t" : 'DROP TABLE IF EXISTS xa_len_t';
    try {
      await driver.query(pool, drop, []);
      await driver.query(pool, k.ddl, []);
      var cols = await driver.getTableSchema(pool, 'xa_len_t');
      var got = {};
      cols.forEach(function(c) { got[c.name] = c.maxLength; });
      assert.deepStrictEqual(got, k.want);
      assert.ok(cols.every(function(c) { return c.dataType && c.udtName; }), 'dataType and udtName are still there');
    } finally {
      await driver.query(pool, drop, []).catch(function() {});
      await driver.close(pool);
    }
  });
});
