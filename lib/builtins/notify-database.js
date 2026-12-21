// The `database` sender of the notify step: one call → one row in a table of
// a saved database connection (PostgreSQL, MySQL, SQL Server). The line says
// which value of the call goes in which column, and whether each call adds a
// row or updates the row with the same key.
//
//   connectionInfoId  the saved database connection (resolved by the host
//                     into `connection`, the login, and `dbType` beside it)
//   table             the table, e.g. courier_events (or dbo.courier_events)
//   each              add (default) — a row per call
//                     update — the row whose `key` column holds the call's
//                     value is updated; none → one is added
//   key               the key column, for update
//   columns           [{ column, from }] — `from` is a path in the call
//                     (current_status, customer.email, scans.0.at),
//                     "$received", the time the call came, or "$newId",
//                     a new unique id (@xeplr/utils generateId, 24
//                     characters) for a text column whose
//                     table gives none itself — written only when the row
//                     is ADDED: an update never changes a row's id;
//                     "$newId.<name>" one id per CALL, the same in every
//                     line of it (one action's new row, another's link)
//                     — or [{ column, value }]: words with {{values}}
//   items             a list in the call (e.g. lines): one row for EACH item,
//                     its values as {{item.sku}} beside the call's own; all
//                     the rows in ONE statement, so a list is written whole
//                     or not at all. Add only.
//
// The table must exist: its own columns and types decide how each value is
// written (dates as dates, numbers as numbers), and a column it does not have
// is refused by name. Only the columns listed are written; nothing of ours is
// added to the table. One statement at a time, each stoppable in the database
// and limited in time there too. Never tried again: a call that timed out may
// still have been written.

var notify = require('../notify');
var dbDrivers = require('../drivers/db');
var internalTables = require('../drivers/db/internalTables');
var procedure = require('../drivers/db/procedure');

var EACH = ['add', 'update'];
var RECEIVED = '$received';
var NEW_ID = '$newId';
var TIME_MS = 15000;
var NAMED_ID = /^\$newId\.([A-Za-z0-9_]{1,40})$/;
// One statement for a list's rows: SQL Server takes at most 1000 rows and
// 2100 values in one INSERT.
var MAX_ITEM_ROWS = 1000;
var MAX_ITEM_VALUES = 2000;
var ITEM = 'item';

function refuse(message, code) {
  var err = new Error(message);
  err.code = code || 'DB_INVALID';
  return err;
}

/**
 * The columns asked for, tidied: [{ column, from }] or [{ column, value }] —
 * `from` one value (a path, $received, $newId), `value` WORDS that may hold
 * {{values}}: "{{first_name}} {{last_name}}", "CheckOutDrop", "cust-{{$newId}}".
 * Refuses an empty column name or one twice.
 */
function mappingOf(columns) {
  var list = (Array.isArray(columns) ? columns : []).map(function(c) {
    var out = { column: String((c && c.column) || '').trim() };
    if (c && typeof c.value === 'string') out.value = c.value;
    else out.from = String((c && c.from) || '').trim();
    return out;
  }).filter(function(c) { return c.column || c.from || (c.value !== undefined && c.value !== ''); });
  if (!list.length) throw refuse('Say which value of the call goes in which column.', 'DB_NO_COLUMNS');
  var seen = {};
  list.forEach(function(c) {
    if (!c.column) throw refuse('A value (' + (c.from || c.value) + ') has no column to go in.', 'DB_NO_COLUMNS');
    var k = c.column.toLowerCase();
    if (seen[k]) throw refuse('The column "' + c.column + '" is given twice.', 'DB_NO_COLUMNS');
    seen[k] = true;
  });
  return list;
}

var TOKEN = /\{\{\s*([^{}\s|]+)\s*\}\}/g;
var ONE_TOKEN = /^\s*\{\{\s*([^{}\s|]+)\s*\}\}\s*$/;

/** Whether a value names a new id: $newId (fresh each time) or $newId.<name> (one per call). */
function isNewId(name) {
  return name === NEW_ID || NAMED_ID.test(name);
}

/**
 * One value: a path in the call, $received, $newId or $newId.<name> — as it is
 * (a list or object as JSON); missing = null. `named` = the call's named ids,
 * shared by its lines (notify's namedIds): made the first time one is asked for.
 */
function oneValue(m, from, data, now, named) {
  if (from === RECEIVED) return now || new Date();
  // The id every xeplr table uses (@xeplr/utils generateId): 24 characters, so it
  // fits the 25 of a Prisma-made id column as well as a text one.
  if (from === NEW_ID) return require('@xeplr/utils/lib/helpers').generateId();
  var n = NAMED_ID.exec(from);
  if (n) {
    var ids = named || {};
    if (!Object.prototype.hasOwnProperty.call(ids, n[1])) ids[n[1]] = require('@xeplr/utils/lib/helpers').generateId();
    return ids[n[1]];
  }
  var v = m.valueAt(data || {}, from);
  return v === undefined || v === '' ? null : (v !== null && typeof v === 'object' ? JSON.stringify(v) : v);
}

/**
 * WORDS WITH {{values}}: one {{value}} alone is that value as it is (a number
 * stays a number, a date a date); words around or between are joined as text,
 * a value not in the call read as nothing. Nothing at all = null.
 */
function wordsValue(m, words, data, now, named) {
  var one = ONE_TOKEN.exec(words);
  if (one) return oneValue(m, one[1], data, now, named);
  var text = String(words).replace(TOKEN, function(all, name) {
    var v = oneValue(m, name, data, now, named);
    return v === null ? '' : v instanceof Date ? v.toISOString() : String(v);
  });
  return text === '' ? null : text;
}

/** Whether a column's words or value ask for a new id. */
function takesNewId(c) {
  if (isNewId(c.from)) return true;
  if (typeof c.value !== 'string') return false;
  var found = false;
  c.value.replace(TOKEN, function(all, name) { if (isNewId(name)) found = true; return all; });
  return found;
}

/** The row a call becomes: { column: value } — a value not in the call is null. */
function rowOf(m, mapping, data, now, named) {
  var row = {};
  mapping.forEach(function(c) {
    if (typeof c.value === 'string') { row[c.column] = wordsValue(m, c.value, data, now, named); return; }
    row[c.column] = c.from ? oneValue(m, c.from, data, now, named) : null;
  });
  return row;
}

/**
 * The rows a call becomes. No `items`: one, rowOf. With `items` (a path to a
 * list in the call): one per item, its values as {{item.…}} beside the call's
 * — a plain {{$newId}} new in each, a named one the same in all. No list
 * there (missing, null, empty) → []; something else there → refused.
 */
function rowsOf(m, mapping, data, now, items, named) {
  if (!items) return [rowOf(m, mapping, data, now, named)];
  var list = m.valueAt(data || {}, items);
  if (list === undefined || list === null || list === '') return [];
  if (!Array.isArray(list)) throw refuse('"' + items + '" in this call is not a list: one row is made for each of its items.', 'DB_ITEMS_NOT_LIST');
  if (list.length > MAX_ITEM_ROWS || list.length * mapping.length > MAX_ITEM_VALUES) {
    throw refuse('"' + items + '" has ' + list.length + ' items: at most ' + Math.min(MAX_ITEM_ROWS, Math.floor(MAX_ITEM_VALUES / mapping.length)) + ' rows of ' + mapping.length + ' columns are written from one call.', 'DB_ITEMS_TOO_MANY');
  }
  return list.map(function(item) {
    var at = Object.assign({}, data);
    at[ITEM] = item;
    return rowOf(m, mapping, at, now, named);
  });
}

/** The table's columns by lower-case name → { name, type, maxLength } (type = the logical type the driver writes with; maxLength of a text column, null when unlimited). */
async function columnsOf(driver, pool, table, run) {
  var parts = String(table).split('.');
  var name = parts.pop();
  var schema = parts.length ? parts.join('.') : undefined;
  var cols = await driver.getTableSchema(pool, name, schema, run);
  var out = {};
  (cols || []).forEach(function(c) {
    out[String(c.name).toLowerCase()] = { name: c.name, type: driver.dataTypeToLogical ? driver.dataTypeToLogical(c.dataType) : 'string',
      maxLength: c.maxLength > 0 ? c.maxLength : null };
  });
  return out;
}

/** The columns that take a new id: [names]. Pass as writeRow's `newIds`. */
function newIdsOf(mapping) {
  return mapping.filter(takesNewId).map(function(c) { return c.column; });
}

/**
 * Writes one call's row: { action: 'added' | 'updated', table }. `line` as the
 * sender takes it; `row` already made (rowOf). `opts.newIds` = the columns
 * holding a new id (newIdsOf): left out of an UPDATE, refused on a column that
 * is not text. Exported for an app's "try it" as well as the sender.
 */
async function writeRow(line, row, opts) {
  return writeRows(line, [row], opts);
}

/**
 * Writes a call's rows: one (writeRow, add or update), or a list's (`items`,
 * add only) in ONE INSERT, so the list is written whole or not at all.
 * → { action: 'added' | 'updated', table, rows }.
 */
async function writeRows(line, rowList, opts) {
  var o = opts || {};
  var row = rowList[0];
  var dbType = line.dbType;
  var driver = dbDrivers.getDriver(dbType);
  dbDrivers.checkDriverRequires('notify (database)', dbType, driver);
  var table = String(line.table).trim();
  var each = String(line.each || 'add');
  var run = { signal: o.signal, timeoutMs: o.timeoutMs || TIME_MS };
  var pool = await driver.connect(line.connection);
  try {
    var known = await columnsOf(driver, pool, table, run);
    if (!Object.keys(known).length) throw refuse('There is no table "' + table + '" in that database.', 'DB_NO_TABLE');
    var names = Object.keys(row);
    var cols = names.map(function(n) {
      var k = known[n.toLowerCase()];
      if (!k) throw refuse('The table "' + table + '" has no column "' + n + '".', 'DB_NO_COLUMN');
      return k;
    });
    // A new id is text: a number column takes its next value from the table (an identity).
    var newIds = (o.newIds || []).map(function(n) { return n.toLowerCase(); });
    cols.forEach(function(c, i) {
      if (newIds.indexOf(names[i].toLowerCase()) !== -1 && c.type !== 'string') {
        throw refuse('The column "' + c.name + '" holds ' + (c.type === 'number' ? 'numbers' : c.type + ' values') + ': a new unique id is text. Give the column a default in the database (an identity) and leave it out of the columns.', 'DB_NEW_ID_TYPE');
      }
    });
    var all = rowList.map(function(r) { return names.map(function(n, i) { return driver.coerceValue(r[n], cols[i].type); }); });
    var values = all[0];
    // A value longer than its column is refused here, by name — the database
    // only says "value too long for type character varying(25)", not where.
    all.forEach(function(vals) { vals.forEach(function(v, i) {
      var c = cols[i];
      if (!c.maxLength || typeof v !== 'string' || v.length <= c.maxLength) return;
      if (newIds.indexOf(names[i].toLowerCase()) !== -1) {
        throw refuse('The column "' + c.name + '" holds at most ' + c.maxLength + ' characters: a new unique id is ' + v.length + '. Make the column longer, or give it a default in the database and leave it out of the columns.', 'DB_NEW_ID_SHORT');
      }
      throw refuse('The value for "' + c.name + '" is ' + v.length + ' characters: the column holds at most ' + c.maxLength + '. Make the column longer, or give it a shorter value from the call.', 'DB_TOO_LONG');
    }); });
    var mark = procedure.placeholders(dbType);
    var q = function(c) { return driver.quoteIdent(c.name); };
    var target = procedure.quoteQualifiedIdent(driver, table);
    if (each === 'update') {
      var keyAt = names.map(function(n) { return n.toLowerCase(); }).indexOf(String(line.key).toLowerCase());
      var sets = [], params = [];
      // A new id is only for a row that is added: an update keeps the row's own.
      cols.forEach(function(c, i) {
        if (i === keyAt || newIds.indexOf(names[i].toLowerCase()) !== -1) return;
        sets.push(q(c) + ' = ' + mark(params.length)); params.push(values[i]);
      });
      if (sets.length) {
        var where = q(cols[keyAt]) + ' = ' + mark(params.length);
        params.push(values[keyAt]);
        var r = await driver.query(pool, 'UPDATE ' + target + ' SET ' + sets.join(', ') + ' WHERE ' + where, params, run);
        if ((r && r.rowCount) > 0) return { action: 'updated', table: table, rows: r.rowCount };
      } else {
        // Only the key: nothing to change in a row that has it.
        var found = await driver.query(pool, 'SELECT 1 AS found FROM ' + target + ' WHERE ' + q(cols[keyAt]) + ' = ' + mark(0), [values[keyAt]], run);
        if (found && found.rows && found.rows.length) return { action: 'updated', table: table, rows: 0 };
      }
    }
    var flat = [];
    var tuples = all.map(function(vals) {
      return '(' + vals.map(function(v) { flat.push(v); return mark(flat.length - 1); }).join(', ') + ')';
    });
    await driver.query(pool, 'INSERT INTO ' + target + ' (' + cols.map(q).join(', ') + ') VALUES ' + tuples.join(', '), flat, run);
    return { action: 'added', table: table, rows: all.length };
  } finally {
    await driver.close(pool);
  }
}

/**
 * What a form offers before a line is saved — the tables of a connection,
 * then a table's columns — read the way the sender reads them. `target` =
 * { dbType, connection } (a resolved connection); opts { signal, timeoutMs }:
 * a person leaving the form stops the read in the database.
 */
async function withPool(target, fn) {
  if (!target || !target.connection || !target.dbType) throw refuse('Choose the database connection.', 'DB_NO_CONNECTION');
  var driver = dbDrivers.getDriver(target.dbType);
  dbDrivers.checkDriverRequires('notify (database)', target.dbType, driver);
  var pool = await driver.connect(target.connection);
  try { return await fn(driver, pool); } finally { await driver.close(pool); }
}

/** The tables of a connection, by name as the sender takes them; our own bookkeeping tables (__xeplr_files…) left out. */
function tablesOf(target, opts) {
  var o = opts || {};
  return withPool(target, async function(driver, pool) {
    var all = await driver.listTables(pool, undefined, { signal: o.signal, timeoutMs: o.timeoutMs || TIME_MS });
    return all.filter(function(name) { return !internalTables.isInternalTable(String(name).split('.').pop()); });
  });
}

/** A table's columns, in their order: [{ name, type }] (type: the logical one); [] when there is no such table. */
function columnsIn(target, table, opts) {
  var o = opts || {};
  return withPool(target, async function(driver, pool) {
    var known = await columnsOf(driver, pool, String(table || '').trim(), { signal: o.signal, timeoutMs: o.timeoutMs || TIME_MS });
    return Object.keys(known).map(function(k) { return known[k]; });
  });
}

/** A line checked before anything is opened: { table, each, mapping }. */
function checkLine(line) {
  if (!line.connection || typeof line.connection !== 'object' || !line.dbType) throw refuse('Choose the database connection to write to.', 'DB_NO_CONNECTION');
  var table = String(line.table || '').trim();
  if (!table) throw refuse('Choose the table to write to.', 'DB_NO_TABLE');
  var each = String(line.each || 'add');
  if (EACH.indexOf(each) === -1) throw refuse('"' + line.each + '" is not what a call does. Choices: ' + EACH.join(', ') + '.', 'DB_EACH_INVALID');
  var mapping = mappingOf(line.columns);
  var items = String(line.items || '').trim();
  if (items && each === 'update') throw refuse('A row for each item in "' + items + '" is added: a list\'s items have no one key to find a row by. Choose add.', 'DB_ITEMS_UPDATE');
  if (each === 'update') {
    var key = String(line.key || '').trim();
    if (!key) throw refuse('Choose the key column: the row with the same value is updated.', 'DB_NO_KEY');
    var keyCol = mapping.filter(function(c) { return c.column.toLowerCase() === key.toLowerCase(); })[0];
    if (!keyCol) throw refuse('The key column "' + key + '" needs a value from the call: add it to the columns.', 'DB_NO_KEY');
    if (takesNewId(keyCol)) throw refuse('The key column "' + key + '" cannot take a new id: no call would find its row again. Give it a value from the call.', 'DB_KEY_NEW_ID');
  }
  return { table: table, each: each, mapping: mapping, items: items };
}

module.exports = notify.senderOf({
  name: 'database',
  label: 'Save to a database',
  kinds: ['xeplr-text'],
  designOptional: true,
  description: 'Writes the call as a row in a table of a saved database connection: a row per call, or the row with the same key updated.',
  inputSchema: [
    { name: 'connectionInfoId', type: 'string', order: 1, required: true,
      description: 'The saved database connection to write to (Settings → Connections).' },
    { name: 'table', type: 'string', order: 2, required: true, description: 'The table, e.g. courier_events.' },
    { name: 'each', type: 'string', order: 3, default: 'add', options: EACH,
      description: 'add: a row per call. update: the row with the same key is updated (added when there is none).' },
    { name: 'key', type: 'string', order: 4, description: 'For update: the key column, e.g. awb.' },
    { name: 'columns', type: 'array', order: 5,
      description: 'Which value of the call goes in which column: [{ column, from }] or [{ column, value }]. from = a path in the call (mtId1–mtId4: the ids its address carried), $received (the time it came), or $newId (a new unique id, written only when the row is added; text columns only). value = words that may hold {{values}}: {{first_name}} {{last_name}}, CheckOutDrop, cust-{{$newId}}; one {{value}} alone keeps its type. $newId.<name> (e.g. $newId.customer) is one id for the whole call, the same in every line of it.' },
    { name: 'items', type: 'string', order: 6,
      description: 'A list in the call, e.g. lines: one row for each of its items (add only), its values as {{item.sku}} beside the call\'s own; written in one statement, whole or not at all. No list there: no row.' }
  ],
  send: async function(ctx) {
    var line = ctx.line || {};
    var checked = checkLine(line);
    var m = await notify.messageModel('notify (database)');
    var data = ctx.values || ctx.data;
    var target = Object.assign({}, line, { table: checked.table, each: checked.each });
    var opts = { signal: ctx.signal, newIds: newIdsOf(checked.mapping) };
    if (checked.items) {
      var rows = rowsOf(m, checked.mapping, data, new Date(), checked.items, ctx.namedIds);
      if (!rows.length) return { channel: checked.table + ' (no items in ' + checked.items + ')', output: { action: 'added', table: checked.table, rows: 0 } };
      var wrote = await writeRows(target, rows, opts);
      return { channel: wrote.table + ' (' + wrote.rows + ' added)', output: wrote };
    }
    var row = rowOf(m, checked.mapping, data, new Date(), ctx.namedIds);
    if (checked.each === 'update') {
      var keyCol = checked.mapping.filter(function(c) { return c.column.toLowerCase() === String(line.key).trim().toLowerCase(); })[0];
      if (row[keyCol.column] === null || row[keyCol.column] === undefined) {
        throw refuse('The key column "' + keyCol.column + '" was blank in this call (' + (keyCol.from || keyCol.value || 'no value') + ').', 'DB_KEY_BLANK');
      }
    }
    var done = await writeRow(target, row, opts);
    return { channel: done.table + ' (' + done.action + ')', output: done };
  }
});

module.exports.rowOf = rowOf;
module.exports.rowsOf = rowsOf;
module.exports.isNewId = isNewId;
module.exports.mappingOf = mappingOf;
module.exports.checkLine = checkLine;
module.exports.RECEIVED = RECEIVED;
module.exports.NEW_ID = NEW_ID;
module.exports.wordsValue = wordsValue;
module.exports.newIdsOf = newIdsOf;
module.exports.takesNewId = takesNewId;
module.exports.tablesOf = tablesOf;
module.exports.columnsIn = columnsIn;
