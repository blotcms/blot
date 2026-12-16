const ensure = require("../../helper/ensure");
const type = require("../../helper/type");

const redis = require("../client");
const entryKey = require("./key").entry;
const codec = require("./codec");

const Entry = require("./instance");

// Entries are read in full, so one MGET over a whole catalog (e.g. every
// entry of a blog, for archives) returns tens of MB that are then parsed
// in a single tick - which blocks the event loop for every other request
// served by this process. Reading BATCH_SIZE entries at a time and yielding
// between batches lets those requests run in between.
//
// On the old Redis host, larger batches also stalled on the network: a
// 938-entry (5.3MB) catalog took 0.8-1.5s at 50-100 entries per MGET, a third
// of the batches stalling 300-500ms, from that host's TCP memory pressure
// (blotcms/blot#2041). On the current host the same catalog reads in 10-17ms
// at 10 to 100 per MGET with no stalls (render-probe --sweep, 8 Oct 2026), so
// 25 is kept only to keep each parse short on large catalogs.
let BATCH_SIZE = 25;

// async get(blogID, entryIDs, [fields])
//
// entryIDs may be a single path (string) or an array of paths. `fields` is
// accepted for call-site compatibility but ignored - every entry is read in
// full with an MGET over the JSON string keys.
//
// Resolves to the entry for a single path (undefined if there is none), or to
// the entries that exist, in the order requested, for an array. A Redis
// failure is logged and rejects with the error: a caller that ignores it
// catches it and carries on with undefined (single) or [] (array), which is
// what the old callback form called back with before its error argument.
async function get(blogID, entryIDs) {
  ensure(blogID, "string");

  let single = false;

  // Empty list of entry IDs, leave now!
  if (type(entryIDs, "array") && !entryIDs.length) {
    return [];
  }

  // We're only getting one entry now...
  if (type(entryIDs, "string")) {
    single = true;
    entryIDs = [entryIDs];
  }

  entryIDs = entryIDs.map(function (entryID) {
    return entryKey(blogID, entryID);
  });

  ensure(entryIDs, "array");

  let entries;

  try {
    entries = await readInBatches(entryIDs);
  } catch (err) {
    console.error(err);
    throw err;
  }

  if (single) return entries[0];

  return entries;
}

// Resolves the entries that exist, in the order requested. Rejects if any
// batch fails, so a partial list is never mistaken for the whole one.
async function readInBatches(keys) {
  const entries = [];

  for (let i = 0; i < keys.length; i += BATCH_SIZE) {
    // Let other requests run before the next batch is read and parsed
    if (i > 0) await new Promise(setImmediate);

    const values = (await redis.mGet(keys.slice(i, i + BATCH_SIZE))) || [];

    values.forEach(function (value) {
      if (value) entries.push(new Entry(codec.decode(value)));
    });
  }

  return entries;
}

module.exports = get;

// Tests lower this to exercise batching without hundreds of entries
Object.defineProperty(module.exports, "BATCH_SIZE", {
  get: function () {
    return BATCH_SIZE;
  },
  set: function (size) {
    BATCH_SIZE = size;
  },
});
