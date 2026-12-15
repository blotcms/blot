// Reads the central directory of a zip archive which the caller keeps (a site
// export in the bucket, app/export), in the jail or in-process (see
// ../index.js). The archive is hostile and so are the args.
//
//   args:  { size, tailOffset, maxEntries, maxBytes, maxRatio }
//   input: the archive's bytes from tailOffset to its end (its "tail"), which
//          must hold the central directory and the end records after it
//
// The output is one JSON array, an entry per record in archive order:
//
//   [name, offset, compressedSize, uncompressedSize, method, crc32]
//
// offset is where the record's local header starts in the archive, so the
// caller can send the zip-entries job the bytes of the entries it wants,
// straight from the bucket. A name ending "/" is a directory.
//
// meta is { error: null, count, bytes }, or for a bad archive
// { error: { reason, path? } } with no output. The reasons are unzip's (zip,
// read, count, size, ratio, path, symlink) and tail (the central directory
// doesn't fit in the tail sent), encrypted and method (not stored or deflated).

const yauzl = require("yauzl");
const { Readable } = require("stream");
const { checkPath, isSymlink, Refusal } = require("./unzip");

// What no caller may raise
const HARD = {
  maxEntries: 200 * 1000,
  maxBytes: 1024 * 1024 * 1024 * 1024,
  maxRatio: 1000,
};

// Below this much output only maxBytes applies
const RATIO_FLOOR = 64 * 1024 * 1024;

const STORED = 0;
const DEFLATED = 8;

function limit(value, max) {
  if (!Number.isSafeInteger(value) || value < 1 || value > max)
    throw new Error("invalid limits");
  return value;
}

// The archive as yauzl reads it: only the tail is here, and a read before it
// is refused, which is what an archive whose directory is too big comes to
class TailReader extends yauzl.RandomAccessReader {
  constructor(tail, tailOffset) {
    super();
    this.tail = tail;
    this.tailOffset = tailOffset;
  }

  _readStreamForRange(start, end) {
    if (start < this.tailOffset) {
      const stream = new Readable({ read() {} });
      process.nextTick(() => stream.destroy(new Refusal("tail")));
      return stream;
    }

    return Readable.from([
      this.tail.subarray(start - this.tailOffset, end - this.tailOffset),
    ]);
  }
}

function open(input, args) {
  return new Promise((resolve, reject) => {
    yauzl.fromRandomAccessReader(
      new TailReader(input, args.tailOffset),
      args.size,
      { lazyEntries: true, autoClose: false, strictFileNames: true },
      (err, zipfile) => {
        if (err)
          return reject(err instanceof Refusal ? err : new Refusal("zip"));
        resolve(zipfile);
      }
    );
  });
}

async function index(input, args, limits) {
  const zipfile = await open(input, args);
  const entries = [];
  let bytes = 0;

  try {
    await new Promise((resolve, reject) => {
      zipfile.on("entry", (entry) => {
        try {
          if (entries.length >= limits.maxEntries) throw new Refusal("count");

          checkPath(entry.fileName);

          if (isSymlink(entry)) throw new Refusal("symlink", entry.fileName);

          // Bit 0 of the flags is encryption
          if (entry.generalPurposeBitFlag & 1)
            throw new Refusal("encrypted", entry.fileName);

          if (
            entry.compressionMethod !== STORED &&
            entry.compressionMethod !== DEFLATED
          )
            throw new Refusal("method", entry.fileName);

          bytes += entry.uncompressedSize;

          if (bytes > limits.maxBytes) throw new Refusal("size");

          entries.push([
            entry.fileName,
            entry.relativeOffsetOfLocalHeader,
            entry.compressedSize,
            entry.uncompressedSize,
            entry.compressionMethod,
            entry.crc32,
          ]);

          zipfile.readEntry();
        } catch (err) {
          reject(err);
        }
      });
      zipfile.on("end", resolve);
      zipfile.on("error", (err) =>
        reject(err instanceof Refusal ? err : new Refusal("read"))
      );
      zipfile.readEntry();
    });
  } finally {
    zipfile.close();
  }

  if (bytes > RATIO_FLOOR && bytes > args.size * limits.maxRatio)
    throw new Refusal("ratio");

  return { entries, bytes };
}

async function run(args, input) {
  if (!args || typeof args !== "object") throw new Error("invalid arguments");

  const checked = {
    size: args.size,
    tailOffset: args.tailOffset,
  };

  if (
    !Number.isSafeInteger(checked.size) ||
    checked.size < 1 ||
    !Number.isSafeInteger(checked.tailOffset) ||
    checked.tailOffset < 0 ||
    checked.tailOffset + input.length !== checked.size
  )
    throw new Error("invalid arguments");

  const limits = {
    maxEntries: limit(args.maxEntries, HARD.maxEntries),
    maxBytes: limit(args.maxBytes, HARD.maxBytes),
    maxRatio: limit(args.maxRatio, HARD.maxRatio),
  };

  try {
    const { entries, bytes } = await index(input, checked, limits);
    return {
      meta: { error: null, count: entries.length, bytes },
      outputs: [Buffer.from(JSON.stringify(entries))],
    };
  } catch (err) {
    if (!(err instanceof Refusal)) throw err;
    const error = { reason: err.reason };
    if (err.path) error.path = err.path.slice(0, 200);
    return { meta: { error }, outputs: [] };
  }
}

module.exports = { run, HARD };
