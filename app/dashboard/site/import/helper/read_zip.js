const sandbox = require("sandbox");
const { HARD } = require("sandbox/jobs/unzip");
const lifecycle = require("../lifecycle");

// Reads an uploaded export archive in the sandbox (app/sandbox/jobs/unzip.js),
// which refuses absolute and upward paths, symlinks and zip bombs. Resolves
// with a Map of each file's path in the archive to its contents.
//
//   readZip(path)                      every file, as long as they fit in one reply
//   readZip(path, { only: [names] })   just those, in as many replies as they take
//   readZip(path, { under: "Articles/" })   just the files in that folder (at the
//                                      top of the archive or one folder down)
//
// A file in `only` that the archive doesn't have is left out of the Map. All
// the files read may add up to at most MAX_TOTAL_BYTES, which each batch
// counts towards, so a small archive of many highly compressed files can't
// fill the process's memory a batch at a time.

const LIMITS = {
  maxEntries: HARD.maxEntries,
  maxBytes: HARD.maxBytes,
  maxRatio: HARD.maxRatio,
};

const MAX_TOTAL_BYTES = 200 * 1024 * 1024;

const REASONS = {
  zip: "This file isn't a zip archive. Upload the .zip file you downloaded.",
  read: "This zip archive could not be read. It may be damaged or password protected.",
  count: "This zip archive has too many files to import.",
  size: "This zip archive is too large to import.",
  ratio: "This zip archive is too large to import.",
  path: "This zip archive could not be read.",
  symlink: "This zip archive could not be read.",
};

async function once(path, extra) {
  lifecycle.check();
  let reply;
  try {
    reply = await sandbox.run("unzip", Object.assign({}, extra, LIMITS), {
      path,
    });
  } catch (err) {
    if (/^SANDBOX_(INPUT|OUTPUT)_TOO_LARGE$/.test(err && err.code))
      throw new Error(REASONS.size, { cause: err });
    throw err;
  }
  lifecycle.check();

  const { meta, outputs } = reply;
  if (!meta || typeof meta !== "object" || !Array.isArray(meta.files))
    throw new Error("unzip: invalid reply");
  if (meta.error) throw new Error(REASONS[meta.error.reason] || REASONS.read);
  if (meta.files.length !== outputs.length)
    throw new Error("unzip: invalid reply");
  return meta.files.map((name, i) => [name, outputs[i]]);
}

module.exports = readZip;
module.exports.MAX_TOTAL_BYTES = MAX_TOTAL_BYTES;

async function readZip(path, { only, under } = {}) {
  const found = new Map();

  if (under) {
    let total = 0;
    for (;;) {
      const batch = await once(path, { under, except: [...found.keys()] });
      if (!batch.length) break;
      for (const [name, data] of batch) {
        total += data.length;
        if (total > MAX_TOTAL_BYTES) throw new Error(REASONS.size);
        found.set(name, data);
      }
    }
    return found;
  }

  if (!only) {
    for (const [name, data] of await once(path)) found.set(name, data);
    return found;
  }

  let wanted = [...new Set(only)];
  let total = 0;
  while (wanted.length) {
    const batch = await once(path, { only: wanted });
    // Nothing more came back: the rest aren't in the archive
    if (!batch.length) break;
    for (const [name, data] of batch) {
      total += data.length;
      if (total > MAX_TOTAL_BYTES) throw new Error(REASONS.size);
      found.set(name, data);
    }
    wanted = wanted.filter((name) => !found.has(name));
  }
  return found;
}
