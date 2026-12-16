const fs = require("fs-extra");
const crypto = require("crypto");
const { join } = require("path");
const zip = require("../../sandbox/zip");
const tempDir = require("../../helper/tempDir");
const s3 = require("../../storage/s3");

// An uploaded export, which may be far bigger than memory, read in the
// sandbox (app/sandbox/zip.js): the zip-index job reads its central
// directory, refusing absolute, upward and control-character paths, symlinks,
// encryption and more entries or bytes than allowed, and zip-entries inflates
// the entries the restore wants, a batch at a time, streamed from where the
// archive is. Nothing here parses the archive. An entry's contents are used
// only once the job has checked its size and CRC-32, and nothing is ever
// written to disk under a name from the archive: each entry goes to a
// temporary file with a name of our own.

// The most of the archive one zip-entries job is sent (the jail allows 2 GiB)
const MAX_BATCH_BYTES = 1024 * 1024 * 1024;
const MAX_BATCH_ENTRIES = 500;

// A JSON file in the export is read whole, so it has a limit of its own
const MAX_JSON_BYTES = 256 * 1024 * 1024;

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

// The jail refuses these already; checked again, as a name decides where a
// file is written
function checkPath(name) {
  if (/^([/\\]|[a-zA-Z]:)/.test(name)) throw new ArchiveError("path", name);
  if (CONTROL_CHARACTERS.test(name)) throw new ArchiveError("path", name);
  if (name.includes("\\")) throw new ArchiveError("path", name);
  if (name.split("/").some((part) => part === ".." || part === "."))
    throw new ArchiveError("path", name);
}

function tmpPath() {
  return join(tempDir(), "restore-" + crypto.randomBytes(12).toString("hex"));
}

// Where the archive is: a local file ({ path }) or one in the bucket ({ key })
function location(source) {
  if (typeof source === "string") return { path: source };
  if (source && (source.path || source.key)) return source;
  throw new Error("Expected { path } or { key }");
}

async function sizeOf(source) {
  if (source.path) return (await fs.stat(source.path)).size;

  const info = await s3.head(source.key);
  if (!info) throw new ArchiveError("The export is no longer there");
  return info.size;
}

// The archive's bytes from start to end (exclusive), as a stream
async function range(source, start, end) {
  if (source.path)
    return fs.createReadStream(source.path, { start, end: end - 1 });

  const data = await s3.get(source.key, {
    range: "bytes=" + start + "-" + (end - 1),
  });
  return data.Body;
}

// Sandbox refusals and failures, as the restore reports them
function translate(err) {
  if (err instanceof ArchiveError) return err;
  if (err && err.code === "EZIP")
    return new ArchiveError(err.reason || "This zip is damaged", err.path);
  if (err && err.code === "SANDBOX_FAILED")
    return new ArchiveError("This zip is damaged");
  return err;
}

class Archive {
  // Resolves to an open Archive, or rejects with an ArchiveError. source is
  // a local path, { path }, or { key } for a zip in the bucket.
  static async open(source) {
    source = location(source);

    const size = await sizeOf(source);
    const tail = tmpPath();
    let entries;

    try {
      entries = await zip.index(size, async (start) => {
        await new Promise((resolve, reject) =>
          range(source, start, size).then((stream) => {
            const out = fs.createWriteStream(tail);
            stream.on("error", reject);
            out.on("error", reject);
            out.on("close", resolve);
            stream.pipe(out);
          }, reject)
        );
        return { path: tail };
      });
    } catch (err) {
      throw translate(err);
    } finally {
      await fs.remove(tail);
    }

    for (const entry of entries) checkPath(entry.name);

    return new Archive(source, size, entries);
  }

  constructor(source, size, entries) {
    this.source = source;
    this.size = size;
    this.entries = new Map(entries.map((entry) => [entry.name, entry]));

    // Where each entry's bytes end: the next entry's start, or the end of
    // the archive (which takes in its central directory too)
    const byOffset = entries.slice().sort((a, b) => a.offset - b.offset);
    this.ends = new Map();
    byOffset.forEach((entry, i) => {
      this.ends.set(
        entry.name,
        i + 1 < byOffset.length ? byOffset[i + 1].offset : size
      );
    });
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

  // Batches of the named entries, in offset order, each a stretch of the
  // archive one job can take
  batches(names) {
    const wanted = names
      .map((name) => {
        const entry = this.entries.get(name);
        if (!entry) throw new ArchiveError("missing", name);
        return entry;
      })
      .sort((a, b) => a.offset - b.offset);

    const batches = [];
    let batch = null;

    for (const entry of wanted) {
      const end = this.ends.get(entry.name);

      if (end - entry.offset > MAX_BATCH_BYTES)
        throw new ArchiveError("size", entry.name);

      if (
        !batch ||
        batch.entries.length >= MAX_BATCH_ENTRIES ||
        end - batch.start > MAX_BATCH_BYTES
      ) {
        batch = { start: entry.offset, end, entries: [] };
        batches.push(batch);
      }

      batch.entries.push(entry);
      batch.end = end;
    }

    return batches;
  }

  // Calls fn(name, localPath) for each named entry, once its contents are
  // in a temporary file and checked. The file is removed after fn.
  async each(names, fn) {
    for (const batch of this.batches(names)) {
      const input = await range(this.source, batch.start, batch.end);
      const files = new Map();

      try {
        await zip.extract(batch.entries, batch.start, input, {
          write: async (entry, chunks) => {
            const local = tmpPath();
            files.set(entry.name, local);
            const out = fs.createWriteStream(local);
            const closed = new Promise((resolve, reject) => {
              out.on("close", resolve);
              out.on("error", reject);
            });
            for await (const chunk of chunks) {
              if (!out.write(chunk))
                await new Promise((resolve) => out.once("drain", resolve));
            }
            out.end();
            await closed;
          },
          verified: async (entry) => {
            const local = files.get(entry.name);
            try {
              await fn(entry.name, local);
            } finally {
              files.delete(entry.name);
              await fs.remove(local);
            }
          },
        });
      } catch (err) {
        throw translate(err);
      } finally {
        if (typeof input.destroy === "function") input.destroy();
        for (const local of files.values()) await fs.remove(local);
      }
    }
  }

  // The entry's contents, read whole: for small files
  async buffer(name, max) {
    const entry = this.entries.get(name);

    if (!entry) throw new ArchiveError("missing", name);
    if (entry.uncompressedSize > max) throw new ArchiveError("size", name);

    let result;
    await this.each([name], async (n, local) => {
      result = await fs.readFile(local);
    });
    return result;
  }

  // The parsed JSON file, or fallback if the archive has no such file
  async json(name, fallback) {
    if (!this.has(name)) return fallback;

    const buffer = await this.buffer(name, MAX_JSON_BYTES);

    try {
      return JSON.parse(buffer.toString());
    } catch (err) {
      throw new ArchiveError("json", name);
    }
  }

  // Nothing is held open between jobs
  close() {}
}

module.exports = { Archive, ArchiveError, checkPath };
