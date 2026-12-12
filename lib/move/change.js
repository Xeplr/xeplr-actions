// CHANGING THE ROWS ON THE WAY — what a host does to a movement's rows after
// they are read and before they are mapped and written.
//
// The change is the HOST'S, handed in as `system.changeRows(rows)`, never in
// the input: input is what a person saved, and a function is code. BI hands
// in its report designer's engine (Work with data: formulas, filters, group
// and total, the pivot, sort); another host can hand in anything that takes
// rows and gives rows back.
//
//   changeRows(rows) → rows      rows in: an async iterable of plain objects
//                                rows out: an array, or an (async) iterable
//
// Order on every source: read → changeRows → column mapping → write. The
// mapping names the CHANGED rows' columns, so a column the change makes
// (a total, a formula) can be renamed or left out like any other.

/**
 * Rename on the way past. A column the mapping does not name is left out —
 * or, with `keepOthers`, kept under its own name (otherColumns: 'keep': the
 * columns a pivot makes from values, a month that first appears next run).
 * No mapping = every column as it is.
 */
async function* mapped(rows, mapping, keepOthers) {
  var named = {};
  for (var j = 0; j < mapping.length; j++) named[mapping[j].from] = true;
  for await (var row of rows) {
    var out = {};
    for (var i = 0; i < mapping.length; i++) out[mapping[i].to] = row[mapping[i].from];
    if (keepOthers) {
      for (var k in row) {
        if (Object.prototype.hasOwnProperty.call(row, k) && !named[k] && !Object.prototype.hasOwnProperty.call(out, k)) out[k] = row[k];
      }
    }
    yield out;
  }
}

/** Any rows (array, iterable, async iterable) as an async iterable. */
async function* each(rows) {
  for await (var row of rows) yield row;
}

/** The host's change, or null when it gave none. */
function changeOf(system) {
  return system && typeof system.changeRows === 'function' ? system.changeRows : null;
}

/**
 * The rows after the host's change and the mapping, as an async iterable.
 * No change and no mapping: the rows as they came.
 */
async function changedAndMapped(rows, change, mapping, keepOthers) {
  var out = rows;
  if (change) {
    var given = await change(out);
    if (!given || (typeof given[Symbol.iterator] !== 'function' && typeof given[Symbol.asyncIterator] !== 'function')) {
      var bad = new Error('move: the change to the rows gave back no rows.');
      bad.code = 'CHANGE_GAVE_NO_ROWS';
      throw bad;
    }
    out = each(given);
  }
  if (mapping && mapping.length) out = mapped(out, mapping, keepOthers);
  return out;
}

/** Whether the input asks to keep the columns its mapping does not name. */
function keepsOthers(input) {
  return Boolean(input && input.otherColumns === 'keep');
}

module.exports = { mapped: mapped, changeOf: changeOf, changedAndMapped: changedAndMapped, keepsOthers: keepsOthers };
