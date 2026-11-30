const fs = require("fs-extra");
const yauzl = require("yauzl");
const { pipeline } = require("stream/promises");

// An uploaded export, read in this process. Other uploaded archives (template
// zips, Drive downloads) are read in the sandbox, but its replies are capped
// well below the size of a site, so an export is read here, with the same
// refusals: absolute, upward and control-character paths, symlinks, more
// entries or bytes than allowed, and entries which inflate past their
// declared size (yauzl checks each entry as it is read). Nothing is written
// to disk under a name from the archive: files are streamed to temporary
// files with names of our own, then into the blog's folder or assets.

const MAX_ENTRIES = 500 * 1000;
const MAX_BYTES = 100 * 1024 * 1024 * 1024;

// How much more than the archive's own size its files may add up to, ignored
// below RATIO_FLOOR
const MAX_RATIO = 1000;
const RATIO_FLOOR = 64 * 1024 * 1024;

// A JSON file in the export is read whole, so it has a limit of its own
const MAX_JSON_BYTES = 256 * 1024 * 1024;

const SYMLINK = 0o120000;
const FILE_TYPE = 0o170000;
// eslint-disable-next-line no-control-regex -- refusing control characters is the point
const CONTROL_CHARACTERS = /[\x00-\x1f\x7f]/;

class ArchiveError extends Error {
  constructor(reason, path) {
    super(path ? "The export can't be read (" + reason + "): " + path : reason);
    this.code = "EARCHIVE";
    this.reason = reason;
    this.path = path;
  }
}

function checkPath(name) {
  if (/^([/\\]|[a-zA-Z]:)/.test(name)) throw new ArchiveError("path", name);
  if (CONTROL_CHARACTERS.test(name)) throw new ArchiveError("path", name);
  if (name.includes("\\")) throw new ArchiveError("path", name);
  if (name.split("/").some((part) => part === ".." || part === "."))
    throw new ArchiveError("path", name);
}

function isSymlink(entry) {
  return ((entry.externalFileAttributes >>> 16) & FILE_TYPE) === SYMLINK;
}

function openZip(path) {
  return new Promise((resolve, reject) => {
    yauzl.open(
      path,
      { lazyEntries: true, autoClose: false, strictFileNames: true },
      (err, zipfile) => {
        if (err) return reject(new ArchiveError("This isn't a zip archive"));
        resolve(zipfile);
      }
    );
  });
}

// Reads the archive's central directory: every entry's name and size, but no
// contents
function readEntries(zipfile) {
  return new Promise((resolve, reject) => {
    const entries = new Map();
    let bytes = 0;

    zipfile.on("entry", (entry) => {
      try {
        if (entries.size >= MAX_ENTRIES) throw new ArchiveError("count");

        checkPath(entry.fileName);

        if (isSymlink(entry)) throw new ArchiveError("symlink", entry.fileName);

        bytes += entry.uncompressedSize;

        if (bytes > MAX_BYTES) throw new ArchiveError("size");

        entries.set(entry.fileName, entry);
        zipfile.readEntry();
      } catch (err) {
        reject(err);
      }
    });
    zipfile.on("end", () => resolve({ entries, bytes }));
    zipfile.on("error", () => reject(new ArchiveError("This zip is damaged")));
    zipfile.readEntry();
  });
}

class Archive {
  // Resolves to an open Archive, or rejects with an ArchiveError
  static async open(path) {
    const stat = await fs.stat(path);
    const zipfile = await openZip(path);

    try {
      const { entries, bytes } = await readEntries(zipfile);

      if (bytes > RATIO_FLOOR && bytes > stat.size * MAX_RATIO)
        throw new ArchiveError("ratio");

      return new Archive(zipfile, entries, bytes);
    } catch (err) {
      zipfile.close();
      throw err;
    }
  }

  constructor(zipfile, entries, bytes) {
    this.zipfile = zipfile;
    this.entries = entries;
    this.bytes = bytes;
  }

  has(name) {
    return this.entries.has(name);
  }

  // The names under prefix, in archive order. A name ending in "/" is a
  // directory.
  names(prefix) {
    const result = [];
    for (const name of this.entries.keys())
      if (name.startsWith(prefix) && name !== prefix) result.push(name);
    return result;
  }

  stream(name) {
    const entry = this.entries.get(name);

    if (!entry) return Promise.reject(new ArchiveError("missing", name));

    return new Promise((resolve, reject) => {
      this.zipfile.openReadStream(entry, (err, stream) => {
        if (err) return reject(new ArchiveError("read", name));
        resolve(stream);
      });
    });
  }

  async buffer(name, max) {
    const entry = this.entries.get(name);

    if (!entry) throw new ArchiveError("missing", name);
    if (entry.uncompressedSize > max) throw new ArchiveError("size", name);

    const chunks = [];
    for await (const chunk of await this.stream(name)) chunks.push(chunk);
    return Buffer.concat(chunks);
  }

  // The parsed JSON file, or fallback if the archive has no such file
  async json(name, fallback) {
    if (!this.has(name)) return fallback;

    try {
      return JSON.parse((await this.buffer(name, MAX_JSON_BYTES)).toString());
    } catch (err) {
      if (err instanceof ArchiveError) throw err;
      throw new ArchiveError("json", name);
    }
  }

  // Writes the entry to a local file
  async extract(name, localPath) {
    await pipeline(await this.stream(name), fs.createWriteStream(localPath));
  }

  close() {
    this.zipfile.close();
  }
}

module.exports = { Archive, ArchiveError, checkPath };
