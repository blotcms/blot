// Reads a zip archive which may be far bigger than memory, such as a site
// export in the bucket, in the sandbox: the zip-index job reads its central
// directory, and zip-entries inflates the entries asked for, a stream in and
// a stream out (see ./README.md). Nothing here parses the archive itself.

const sandbox = require("./");

// The most of an archive's end sent to zip-index: the central directory and
// what follows it must fit (proxy/unit/sandbox/jail.js allows 33 MiB in)
const MAX_TAIL_BYTES = 32 * 1024 * 1024;

// The most entries zip-entries takes at once (app/sandbox/jobs/zip-entries.js)
const MAX_BATCH_ENTRIES = require("./jobs/zip-entries").MAX_ENTRIES;

const LIMITS = {
  maxEntries: 200 * 1000,
  maxBytes: 1024 * 1024 * 1024 * 1024,
  maxRatio: 1000,
};

class ZipError extends Error {
  constructor(reason, path) {
    super(path ? "zip: " + reason + ": " + path : "zip: " + reason);
    this.code = "EZIP";
    this.reason = reason;
    this.path = path;
  }
}

// The archive's entries, [{ name, offset, compressedSize, uncompressedSize,
// method, crc32 }] in archive order. size is the archive's size and
// readTail(start) resolves to its bytes from start to the end (a Buffer).
// Rejects with a ZipError for an archive the job refuses.
async function index(size, readTail) {
  const tailOffset = Math.max(0, size - MAX_TAIL_BYTES);
  const tail = await readTail(tailOffset);
  const { meta, outputs } = await sandbox.run(
    "zip-index",
    Object.assign({ size, tailOffset }, LIMITS),
    tail
  );

  if (meta.error) throw new ZipError(meta.error.reason, meta.error.path);

  return JSON.parse(outputs[0].toString()).map(
    ([name, offset, compressedSize, uncompressedSize, method, crc32]) => ({
      name,
      offset,
      compressedSize,
      uncompressedSize,
      method,
      crc32,
    })
  );
}

// Reads a stream a line, or a number of bytes, at a time
class Reader {
  constructor(stream) {
    this.iterator = stream[Symbol.asyncIterator]();
    this.buffer = Buffer.alloc(0);
  }

  async fill() {
    const next = await this.iterator.next();
    if (next.done) throw new ZipError("output ended early");
    this.buffer = this.buffer.length
      ? Buffer.concat([this.buffer, next.value])
      : next.value;
  }

  async line() {
    let end;
    while ((end = this.buffer.indexOf(10)) === -1) {
      if (this.buffer.length > 4096) throw new ZipError("bad output");
      await this.fill();
    }
    const text = this.buffer.subarray(0, end).toString();
    this.buffer = this.buffer.subarray(end + 1);
    return JSON.parse(text);
  }

  async *chunks(n) {
    while (n > 0) {
      if (!this.buffer.length) await this.fill();
      const take = Math.min(n, this.buffer.length);
      yield this.buffer.subarray(0, take);
      this.buffer = this.buffer.subarray(take);
      n -= take;
    }
  }
}

// Inflates entries (from index, in offset order), from input: a Readable of
// the archive's bytes from start, up to the end of the last entry's data.
// For each entry, write(entry, chunks) is given its contents as an async
// iterable of Buffers, which it must read to the end; once the job has
// checked the entry's size and CRC-32, verified(entry) is awaited. An entry's
// contents must not be used until then: if the job fails, the promise
// rejects and verified is never called for the entry it was on.
async function extract(entries, start, input, { write, verified }) {
  if (entries.length > MAX_BATCH_ENTRIES)
    throw new Error("zip: at most " + MAX_BATCH_ENTRIES + " entries a batch");

  const output = await sandbox.stream(
    "zip-entries",
    {
      start,
      entries: entries.map((e) => [
        e.name,
        e.offset,
        e.compressedSize,
        e.uncompressedSize,
        e.method,
        e.crc32,
      ]),
    },
    input
  );

  const reader = new Reader(output);

  try {
    for (let i = 0; i < entries.length; i++) {
      const header = await reader.line();

      if (header.i !== i || header.size !== entries[i].uncompressedSize)
        throw new ZipError("bad output");

      await write(entries[i], reader.chunks(header.size));

      const check = await reader.line();
      if (check.verified !== i) throw new ZipError("bad output");

      await verified(entries[i]);
    }

    const end = await reader.line();
    if (end.done !== true) throw new ZipError("bad output");
  } finally {
    output.destroy();
  }
}

module.exports = {
  MAX_TAIL_BYTES,
  MAX_BATCH_ENTRIES,
  LIMITS,
  ZipError,
  extract,
  index,
};
