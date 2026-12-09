const fs = require("fs-extra");
const lifecycle = require("../lifecycle");

// Importers that read media from an export's archives (Instagram, Tumblr) write
// a few entries at a time, so that neither the export nor its media is held
// in memory whole. An entry's media are refs, { archive, name, size }, an
// index into the archives and a name in it, and are read together with the
// rest of their group's.
//
// Groups are of at most BATCH_BYTES of media (uncompressed) and BATCH_FILES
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

module.exports = { BATCH_BYTES, batched, load };
