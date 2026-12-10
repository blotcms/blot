const fs = require("fs-extra");
const lifecycle = require("../lifecycle");

// Reads the images an export's entries name out of its archives
// (helper/archive.js) a few entries at a time, for a source that takes its
// images from the export (see local_images.js). The export is never held in
// memory or on disk whole.
//
// A source gives each entry
//
//   images: [], refs: [{ archive, name, size, base, alt }]
//
// where archive is the index of the zip, name the file's name in it, size its
// uncompressed size, base the name to hint for its file and alt its
// description, if it has one. preparer() returns the function to pass to
// importEntries as prepare. It reads the photos of a group of entries when
// the first of them is written, and lets them go when the next group's are,
// and fills in each entry's images.

// The photos of the entries being written are read together, up to
// BATCH_BYTES of them (uncompressed) and BATCH_FILES, so the heap stays small
const BATCH_BYTES = 48 * 1024 * 1024;
const BATCH_FILES = 100;

// The entries in order, in groups whose photos are read together. Each entry
// gets the number of its group as batch, and each group is a list of them.
function batched(entries) {
  const batches = [];
  let bytes = 0;
  let files = 0;

  for (const made of entries) {
    const size = made.refs.reduce((sum, ref) => sum + ref.size, 0);
    if (
      !batches.length ||
      bytes + size > BATCH_BYTES ||
      files + made.refs.length > BATCH_FILES
    ) {
      batches.push([]);
      bytes = 0;
      files = 0;
    }
    bytes += size;
    files += made.refs.length;
    made.batch = batches.length - 1;
    batches[made.batch].push(made);
  }

  return batches;
}

// Reads the photos of some entries, a zip at a time, into a Map of
// "<archive>:<name>" to its bytes
async function load(archives, group) {
  const wanted = archives.map(() => new Set());
  for (const made of group)
    for (const ref of made.refs) wanted[ref.archive].add(ref.name);

  const data = new Map();
  for (let index = 0; index < archives.length; index++) {
    lifecycle.check();
    await archives[index].each([...wanted[index]], async (name, local) => {
      lifecycle.check();
      data.set(index + ":" + name, await fs.readFile(local));
    });
  }
  return data;
}

function preparer(archives, entries) {
  const batches = batched(entries);
  let loaded = { batch: -1, data: new Map() };

  return async function prepare(made) {
    if (loaded.batch !== made.batch) {
      loaded = { batch: -1, data: new Map() };
      loaded = {
        batch: made.batch,
        data: await load(archives, batches[made.batch]),
      };
    }

    for (const ref of made.refs) {
      const data = loaded.data.get(ref.archive + ":" + ref.name);
      if (data) made.images.push({ name: ref.base, data, alt: ref.alt });
    }
    delete made.refs;
    return made;
  };
}

module.exports = { BATCH_BYTES, batched, load, preparer };
